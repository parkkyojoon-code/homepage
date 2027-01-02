import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {readFileSync,readdirSync} from 'node:fs'
import {after,before,beforeEach,describe,it} from 'node:test'
import {PGlite} from '@electric-sql/pglite'
import {payssamBillingProvider} from '../.regular-build/lib/daechion/payssam.js'
import {adminClasses,confirmOnsite,registerWeb} from '../.regular-build/lib/regular/ledger.js'
import {sendNextBill,pollNextPayment,verifyNextBillClosure} from '../.regular-build/lib/regular/billing.js'
import {regularBillClosure} from '../.regular-build/lib/regular/bill-closure-admin.js'
import {billingBoard,readReceiptStatus} from '../.regular-build/lib/regular/payment.js'
import {makeOperon} from '../.regular-build/lib/regular/operon.js'
import {quoteWeb} from '../.regular-build/lib/regular/policy.js'

const db=new PGlite()
const sql=path=>readFileSync(new URL('../db/'+path,import.meta.url),'utf8')
const first=async(query,params)=>(await db.query(query,params)).rows[0]
const origin='https://example.org'
const student={name:'검수학생',studentPhone:'01000001001'}
const settings={
  onlineTuition:150000,offlineTuition:200000,textbookFee:10000,lectureId:'21',lessonId:'211',
  offlineLectureIds:['21'],classes:[{classId:'sat',campus:'대치',schedule:'토요일'}],
}
const catalog={tenantId:'test-school',lectures:[{id:'21',name:'검수용',opened:true,lessons:[{id:'211',name:'첫 차시'}]}]}
const original=makeOperon(settings,catalog,true)
const extra=makeOperon({...settings,details:{name:'추가 반',description:'',duration:'',keywords:[],image:'/images/suri.jpg'}},
  catalog,true,'p1-'+randomUUID())
let response,calls
const provider=payssamBillingProvider({
  apiKey:'fake',member:'demo',merchant:'fixture',callbackUrl:origin+'/api/daechion/payssam/notification',
  async fetcher(url,init) {
    const path=new URL(url).pathname
    const {bill,bill_id}=JSON.parse(init.body)
    const id=bill?.bill_id??bill_id
    calls.push({path,id})
    return Response.json({code:'0000',bill_id:id,...(bill?{}:response)})
  },
})
const asWorker=async fn=>{
  await db.exec('SET ROLE regular27_billing')
  try {return await fn()} finally {await db.exec('RESET ROLE')}
}
const verify=()=>asWorker(()=>verifyNextBillClosure(db,provider))
const submit=async(offer=original,key=randomUUID())=>{
  const req={student,classId:'online',payerPhone:'01000001002'}
  const {snapshot}=quoteWeb(offer,req)
  const replay=()=>registerWeb(db,key,req,snapshot,{productId:offer.productId,version:offer.revision,agreed:true})
  const {id}=await replay()
  return {id,replay,status:()=>readReceiptStatus(db,key,snapshot,offer.productId)}
}
const onsite=async()=>confirmOnsite(db,randomUUID(),{student,classId:(await adminClasses(db)).classes[0].classId,
  checkedBy:'검수',evidence:{kind:'roster',reference:'검수 1행'}})
const bill=async()=>{
  const order=await submit()
  await db.query(`INSERT INTO regular27.lms_bill_checks(registration_id,binding,state,checked_at,next_try)
    SELECT registration_id,binding,'ready',now(),now()+interval '100 seconds'
      FROM regular27.lms_bill_input WHERE registration_id=$1`,[order.id])
  assert.equal(await asWorker(()=>sendNextBill(db,provider,{from:'2001-01-01T00:00:00Z'})),'sent')
  await db.exec("UPDATE regular27.bills SET next_check=now() WHERE phase='waiting'")
  assert.equal(await asWorker(()=>pollNextPayment(db,provider,{all:true})),'review')
  const [row]=await billingBoard(db)
  return {...order,request:{requestKey:randomUUID(),registrationId:order.id,billId:row.billId,
    checkedBy:'확인자',reason:'기존 청구 수신 번호 정정',confirmedUnpaid:true}}
}
const post=async(body,authed=true,host=origin)=>(await regularBillClosure(new Request(origin+'/api/admin/regular/bill-closure',{
  method:'POST',headers:{'Content-Type':'application/json',origin:host},body:JSON.stringify(body),
}),{origin,enabled:true,authed:async()=>authed,run:fn=>fn(db)})).status

describe('미수납 파기 신청의 명시적 종결',()=>{
  before(async()=>{
    for(const file of readdirSync(new URL('../db/regular/',import.meta.url)).filter(f=>/^\d{3}_.*\.sql$/.test(f)).sort())
      await db.exec(sql('regular/'+file))
    await db.exec(`CREATE ROLE regular27_billing; CREATE ROLE regular27_lms;
      CREATE ROLE regular27_cards; CREATE ROLE regular27_notices; CREATE ROLE regular27_discord;
      CREATE SCHEMA daechion_orders; CREATE SCHEMA daechion_automation;
      CREATE TABLE daechion_orders.phone_claims (phone text);
      CREATE TABLE daechion_automation.identity_phone_claims (phone text);
      CREATE TABLE daechion_automation.browser_sessions
        (tenant_id text,seed_fingerprint text,state_ciphertext text,revision int,updated_at timestamptz);`)
    await db.exec('CALL regular27.refresh_lms_claim_sources()')
    await db.exec(sql('regular-ops/worker-roles.sql'))
    await db.exec(sql('regular-ops/reliability-roles.sql'))
    await db.exec(sql('regular-ops/safeguard-roles.sql'))
    await db.query('INSERT INTO regular27.products(product_id,offer) VALUES ($1,$2)',[extra.productId,JSON.stringify(extra)])
  })
  after(()=>db.close())
  beforeEach(async()=>{
    calls=[]
    response={appr_state:'D'}
    await db.exec('TRUNCATE regular27.students CASCADE')
    await db.query("UPDATE regular27.intake SET roster_imported_at=now(),roster_file='demo',next_number=8,offer=$1",
      [JSON.stringify(original)])
  })
  it('관리자가 요청한 원 청구번호만 다시 조회하고 종결한 후 한 번만 새 상품을 신청할 수 있다',async()=>{
    const {id,request,status,replay}=await bill()
    assert.equal((await billingBoard(db))[0].closure,'available')
    assert.equal(await status(),'review')
    assert.equal(await verify(),'empty')
    assert.equal(await post(request),202)
    assert.equal(await post(request),202)
    assert.equal(await post({...request,requestKey:randomUUID()}),409)
    assert.equal((await billingBoard(db))[0].closure,'queued')
    await assert.rejects(submit(extra),{code:'BILL_REVIEW'})
    await assert.rejects(onsite(),{code:'BILL_REVIEW'})
    assert.equal(await verify(),'closed')
    assert.equal(await verify(),'empty')
    assert.equal((await billingBoard(db))[0].status,'closed')
    assert.equal(await status(),'closed')
    assert.deepEqual(calls.map(c=>c.path),['/if/bill/send','/if/bill/read','/if/bill/read'])
    assert.ok(calls.every(c=>c.id===request.billId))
    const next=await submit(extra)
    assert.notEqual(next.id,id)
    assert.deepEqual(await replay(),{id,duplicate:true})
    assert.equal(await status(),'closed')
    assert.equal(await next.status(),'processing')
    await assert.rejects(submit(),{code:'ALREADY_REGISTERED'})
    assert.equal(await post(request),202)
    assert.equal(await post({...request,requestKey:randomUUID()}),409)
    assert.equal(await verify(),'empty')
    assert.deepEqual(await first(`SELECT
      (SELECT count(*)::int FROM regular27.registrations) AS applications,
      (SELECT count(*)::int FROM regular27.students) AS students,
      (SELECT count(*)::int FROM regular27.bills) AS bills,
      (SELECT count(*)::int FROM regular27.lms_jobs) AS lms,
      (SELECT count(*)::int FROM regular27.roster_jobs) AS roster`),{applications:2,students:1,bills:1,lms:0,roster:0})
  })
  it('대신 관리자 직접 추가도 가능하고 이때 추가 청구서가 없다',async()=>{
    const {request}=await bill()
    assert.equal(await post(request),202)
    assert.equal(await verify(),'closed')
    assert.equal((await onsite()).duplicate,false)
    await assert.rejects(submit(extra),{code:'ALREADY_REGISTERED'})
    assert.equal(await sendNextBill(db,provider,{from:'2001-01-01T00:00:00Z'}),'empty')
    assert.equal(calls.filter(c=>c.path==='/if/bill/send').length,1)
  })
  it('미인증·다른 출처·미확인·잘못된 번호의 요청은 차단한다',async()=>{
    const {request}=await bill()
    assert.equal(await post(request,false),401)
    assert.equal(await post(request,true,'https://different.example.org'),403)
    assert.equal(await post({...request,confirmedUnpaid:false}),400)
    assert.equal(await post({...request,billId:'8'.repeat(20)}),409)
    assert.equal(await verify(),'empty')
  })
  it('최초 결제취소 응답은 미수납 파기에 포함하지 않는다',async()=>{
    response={appr_state:'C'}
    const {request}=await bill()
    assert.equal(await post(request),409)
    assert.equal((await billingBoard(db))[0].closure,undefined)
    await assert.rejects(submit(extra),{code:'BILL_REVIEW'})
  })
  for(const patch of [{appr_state:'W'},{appr_state:'C'},{appr_state:'F',appr_price:'160000'},
    {appr_price:'160000'},{appr_num:'000123'},{appr_origin_dt:'20270102183000'},{appr_cancel_dt:'20270102183200'},
    {appr_dt:'잘못된 형식'},{appr_price:'??'}]) {
    it('재조회에 결제 가능·승인·환불·상충 증거가 있으면 차단한다 '+JSON.stringify(patch),async()=>{
      const {request}=await bill()
      assert.equal(await post(request),202)
      response={...response,...patch}
      assert.equal(await verify(),'blocked')
      assert.equal((await billingBoard(db))[0].closure,'blocked')
      assert.equal(await post({...request,requestKey:randomUUID()}),409)
      await assert.rejects(submit(extra),{code:'BILL_REVIEW'})
    })
  }
  it('조회 장애가 나면 임의 해제 없이 담당자가 새로 승인해야 한다',async()=>{
    const {request}=await bill()
    assert.equal(await post(request),202)
    response={code:'9999'}
    assert.equal(await verify(),'retry')
    assert.equal((await billingBoard(db))[0].closure,'retry')
    response={appr_state:'D'}
    assert.equal(await verify(),'empty')
    await assert.rejects(submit(extra),{code:'BILL_REVIEW'})
    assert.equal(await post({...request,requestKey:randomUUID()}),202)
    assert.equal(await verify(),'closed')
  })
  it('다른 사업장으로 재조회하거나 만료된 요청을 실행하지 않는다',async()=>{
    const {request}=await bill()
    assert.equal(await post(request),202)
    assert.equal(await verifyNextBillClosure(db,{...provider,accountId:'other'}),'retry')
    assert.equal(await post({...request,requestKey:randomUUID()}),202)
    await db.exec("UPDATE regular27.bill_closures SET requested_at=now()-interval '16 minutes' WHERE state='queued'")
    assert.equal(await verify(),'retry')
    assert.equal(calls.length,2)
    await assert.rejects(submit(extra),{code:'BILL_REVIEW'})
  })
  it('재조회 중 선점이 만료되면 뒤늦은 파기 응답이 새로운 환불 판정을 덮어쓰지 않는다',async()=>{
    const {request}=await bill()
    assert.equal(await post(request),202)
    const late=await verifyNextBillClosure(db,{...provider,async read(id,options) {
      const stale=await provider.read(id,options)
      await db.exec("UPDATE regular27.bill_closures SET lease_until=now()-interval '1 minute'")
      response={appr_state:'C'}
      assert.equal(await verify(),'blocked')
      return stale
    }})
    assert.equal(late,'stale')
    assert.equal((await billingBoard(db))[0].closure,'blocked')
    await assert.rejects(submit(extra),{code:'BILL_REVIEW'})
  })
  it('다른 청구번호로 온 파기 응답은 승인 근거가 되지 않는다',async()=>{
    const {request}=await bill()
    assert.equal(await post(request),202)
    response={appr_state:'D',bill_id:'71234567890123456789'}
    assert.equal(await verify(),'retry')
    await assert.rejects(submit(extra),{code:'BILL_REVIEW'})
  })
  it('첫 파기 응답에 수납 흔적이 있으면 종결 요청 자체를 차단한다',async()=>{
    response={appr_state:'D',appr_origin_num:'1234'}
    const {request}=await bill()
    assert.equal(await post(request),409)
    assert.equal(await verify(),'empty')
  })
})

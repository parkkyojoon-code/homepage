import {before,after,beforeEach,describe,it} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {readFileSync,readdirSync} from 'node:fs'
import {PGlite} from '@electric-sql/pglite'
import {registerWeb,readReceiptStatus,reserveFirstBill} from '../.regular-build/lib/regular/ledger.js'
import {quoteWeb} from '../.regular-build/lib/regular/policy.js'
import {closedDetails,correctClosed} from '../.regular-build/lib/regular/closed-edit.js'
import {regularBillingRecovery} from '../.regular-build/lib/regular/billing-recovery-admin.js'
import {pollNextPayment,sendNextBill,verifyNextBillClosure} from '../.regular-build/lib/regular/billing.js'
import {requestBillClosure} from '../.regular-build/lib/regular/bill-closure.js'
import {payssamBillingProvider} from '../.regular-build/lib/daechion/payssam.js'

const db=new PGlite()
const sql=file=>readFileSync(new URL('../db/'+file,import.meta.url),'utf8')
const first=async text=>(await db.query(text)).rows[0]
const origin='https://example.org'
const offer={year:2027,revision:randomUUID(),productId:'operon-2027',visible:true,webPublished:true,
  onlineTuition:10000,offlineTuition:24000,textbookFee:1000,sections:[
    {mode:'online',classId:'online',enabled:true,tenantId:'qa',lectureId:'11',lessonId:'1'}]}
const student={name:'검수학생',studentPhone:'01000001001',guardianPhone:null}
const apply=async(person=student)=>{
  const key=randomUUID(),req={student:person,classId:'online',payerPhone:'01000001002'}
  const {snapshot}=quoteWeb(offer,req)
  const {id}=await registerWeb(db,key,req,snapshot,{productId:offer.productId,version:offer.revision,agreed:true})
  return {id,status:()=>readReceiptStatus(db,key,snapshot)}
}
const ready=()=>db.exec(`INSERT INTO regular27.lms_bill_checks(registration_id,binding,state,checked_at,next_try)
    SELECT registration_id,binding,'ready',now(),now()+interval '100 seconds' FROM regular27.lms_bill_input
    ON CONFLICT(registration_id) DO UPDATE SET binding=excluded.binding,checked_at=now(),next_try=excluded.next_try`)
let replies,unknown,sends
const provider=payssamBillingProvider({
  apiKey:'example',member:'example',merchant:'example',callbackUrl:origin+'/api/daechion/payssam/notification',
  async fetcher(url,init) {
    const {bill,bill_id}=JSON.parse(init.body)
    if (bill) {
      sends++
      if(unknown)throw Error('connection lost')
      return Response.json({code:'0000',bill_id:bill.bill_id})
    }
    if(!replies.length)throw Error('unknown')
    return Response.json({code:'0000',bill_id,...replies.shift()})
  },
})
async function worker(fn) {
  await db.exec('SET ROLE regular27_billing')
  try {return await fn()}finally{await db.exec('RESET ROLE')}
}
const dispatch=()=>worker(()=>sendNextBill(db,provider,{from:'2001-01-01T00:00:00Z'},true))
const verify=()=>worker(()=>verifyNextBillClosure(db,provider))
const poll=()=>worker(()=>pollNextPayment(db,provider,{all:true}))
const check=async(reply)=>{
  if(reply)replies.push(reply)
  await db.exec(`UPDATE regular27.bills SET next_check=CASE WHEN next_check IS NOT NULL THEN now() END,
    checked_at=CASE WHEN reason='time' THEN now()-interval '2 minutes' ELSE checked_at END`)
  return poll()
}
async function call(body,auth=true,site=origin) {
  const request=new Request(origin+'/api/admin/regular/billing-recovery',{
    headers:{origin:site,'Content-Type':'application/json'},method:body?'POST':'GET',body:body&&JSON.stringify(body)})
  return regularBillingRecovery(request,{origin,enabled:true,authed:async()=>auth,run:fn=>fn(db)})
}
const post=async(...args)=>(await call(...args)).status
const items=async()=>{const res=await call();assert.equal(res.status,200);return res.json()}
const current=async()=>{const rows=await items(); assert.equal(rows.length,1); return rows[0]}
const action=({registrationId,binding,billId,lastAction,checkedAt},type)=>({
  registrationId,binding,billId,lastAction,checkedAt,action:type,requestKey:randomUUID(),checkedBy:'담당',
  confirmed:true,reason:'대조 완료',...(type==='unissued'?{confirmedMissing:billId}:{})})
const applyAndSend=async()=>{
  const entry=await apply()
  await ready()
  assert.equal(await dispatch(),unknown?'uncertain':'sent')
  return entry
}
const partial={appr_state:'F',appr_price:'11000'}
const approval=()=>({...partial,appr_dt:new Date().toISOString()})
const destroyed={appr_state:'D'}

describe('신청별 청구 대기 및 수납 복구',()=>{
  before(async()=>{
    for(const f of readdirSync(new URL('../db/regular/',import.meta.url)).filter(f=>/^\d{3}_.*\.sql$/.test(f)).sort())
      await db.exec(sql('regular/'+f))
    await db.exec(`CREATE SCHEMA daechion_orders; CREATE SCHEMA daechion_automation;
      CREATE TABLE daechion_orders.phone_claims(phone text);
      CREATE TABLE daechion_automation.identity_phone_claims(phone text);
      CREATE TABLE daechion_automation.browser_sessions (
        tenant_id text,seed_fingerprint text,state_ciphertext text,revision int,updated_at timestamptz);
      CREATE ROLE regular27_lms; CREATE ROLE regular27_billing; CREATE ROLE regular27_cards; CREATE ROLE regular27_notices;
      CALL regular27.refresh_lms_claim_sources();`)
    for(const file of ['worker-roles','reliability-roles','safeguard-roles','billing-recovery-roles'])
      await db.exec(sql('regular-ops/'+file+'.sql'))
    await db.exec(sql('regular-ops/alert-candidates.sql'))
  })
  after(()=>db.close())
  beforeEach(async()=>{
    replies=[];unknown=false;sends=0
    await db.exec('TRUNCATE regular27.students CASCADE')
    await db.query('UPDATE regular27.intake SET offer=$1,roster_imported_at=now(),next_number=8',[JSON.stringify(offer)])
  })
  it('30일 대기한 신청은 비공개 전환 후 조회에 성공해도 자동 발송하지 않으며 재승인 후 새 점검을 요구한다',async()=>{
    const {id,status}=await apply()
    await ready()
    await db.exec("UPDATE regular27.registrations SET created_at=now()-interval '30 days'; UPDATE regular27.intake SET offer=NULL")
    assert.equal(await first('SELECT registration_id FROM regular27.lms_bill_input'),undefined)
    assert.equal(await dispatch(),'empty')
    await assert.rejects(reserveFirstBill(db,id,'example','80000000000000000001'),{code:'BILL_REVIEW'})
    const stale=await current()
    assert.equal(stale.status,'stale')
    assert.equal((await first("SELECT problem FROM regular27.alert_candidates WHERE stage='billing'")).problem,'stale')
    assert.equal(await status(),'review')
    const approve=action(stale,'resume')
    assert.equal(await post(approve),200)
    assert.equal(await post(approve),200)
    assert.equal(await dispatch(),'empty')
    await ready()
    assert.equal(await dispatch(),'sent')
    assert.equal(await dispatch(),'empty')
    assert.equal(await post(action(stale,'cancel')),409)
    assert.equal(sends,1)
    assert.equal((await first('SELECT count(*) AS n FROM regular27.bill_actions')).n,1)
  })
  it('로그인, 출처, 확인과 정보 변경을 검증하며 보류 중에도 다른 웹 신청은 발송한다',async()=>{
    await apply()
    const row=await current(),pause=action(row,'pause')
    assert.equal(await post(pause,false),401)
    assert.equal(await post(pause,true,'https://invalid.example.org'),403)
    assert.equal(await post({...pause,confirmed:false}),400)
    assert.equal(await post(pause),200)
    assert.equal(await post(action(row,'cancel')),409)
    assert.equal((await current()).status,'paused')
    assert.equal(await first('SELECT registration_id FROM regular27.lms_bill_input'),undefined)
    await db.exec("UPDATE regular27.registrations SET created_at=now()-interval '30 minutes'")
    assert.equal(await first("SELECT problem FROM regular27.alert_candidates WHERE stage='billing'"),undefined)
    const approve=action(await current(),'resume')
    await db.exec("UPDATE regular27.students SET name='수정'")
    assert.equal(await post(approve),409)
    await apply({...student,name:'다른학생',studentPhone:'01000001009'})
    await ready()
    assert.equal(await dispatch(),'sent')
    assert.equal(await dispatch(),'empty')
    assert.equal((await current()).name,'수정')
  })
  it('미청구 종결은 원래 접수를 보존하고 본인 확인 후 이름 정정과 새 신청을 받는다',async()=>{
    const {id,status}=await apply()
    await db.exec(`INSERT INTO regular27.lms_bill_checks(registration_id,binding,state,issue,issue_since,checked_at,next_try)
      SELECT registration_id,binding,'review','identity',now(),now(),now() FROM regular27.lms_bill_input`)
    assert.equal(await status(),'review')
    assert.equal(await dispatch(),'empty')
    assert.equal(await post(action(await current(),'cancel')),200)
    assert.equal(await status(),'closed')
    const corrected={...student,name:'학생정정'}
    await assert.rejects(apply(corrected),{code:'IDENTITY_REVIEW'})
    const detail=await closedDetails(db,id)
    await correctClosed(db,randomUUID(),{action:'correctClosed',id,student:corrected,version:detail.version,
      checkedBy:'담당자',reason:'본인 확인 완료',identityChecked:true})
    assert.notEqual((await apply(corrected)).id,id)
    assert.equal(await status(),'closed')
    assert.equal(sends,0)
  })
  it('통신 장애만으로 풀지 않고 미발급 대조와 재조회 이후 명시적으로 종결한다',async()=>{
    unknown=true
    const {id,status}=await applyAndSend()
    await db.exec("UPDATE regular27.bills SET reserved_at=now()-interval '20 minutes'")
    for(let i=0;i<6;i++)assert.equal(await check(),'uncertain')
    await assert.rejects(apply(),{code:'BILL_REVIEW'})
    const pending=await current()
    assert.equal(await post(action(pending,'unissued')),409)
    assert.equal(await post(action(pending,'reread')),200)
    assert.equal(await post(action(await current(),'unissued')),409)
    assert.equal(await poll(),'uncertain')
    const close=action(await current(),'unissued')
    assert.equal(await post({...close,confirmedMissing:'8'.repeat(20)}),400)
    assert.equal(await post(close),200)
    assert.equal(await post(close),200)
    assert.equal(await status(),'closed')
    assert.equal((await closedDetails(db,id)).version,0)
    assert.equal(await check(approval()),'empty')
    assert.notEqual((await apply()).id,id)
    assert.equal(sends,1)
  })
  for(const late of [true,false])it('발송 성공 또는 미납 응답이 한 번이라도 있으면 미발급 종결을 차단 '+late,async()=>{
    unknown=late
    await applyAndSend()
    await db.exec("UPDATE regular27.bills SET reserved_at=now()-interval '20 minutes'")
    if(late)assert.equal(await check({appr_state:'W'}),'waiting')
    for(let i=0;i<4;i++)await check()
    assert.equal(await post(action(await current(),'reread')),200)
    await poll()
    assert.equal(await post(action(await current(),'unissued')),409)
    assert.equal(await check(approval()),'paid')
    assert.equal(sends,1)
  })
  it('청구 미발급 종결 화면을 연 사이 승인되면 기존 수납만 인정한다',async()=>{
    unknown=true
    await applyAndSend()
    await db.exec("UPDATE regular27.bills SET reserved_at=now()-interval '20 minutes'")
    for(let i=0;i<4;i++)await check()
    await post(action(await current(),'reread'))
    await poll()
    const close=action(await current(),'unissued')
    assert.equal(await check(approval()),'paid')
    assert.equal(await post(close),409)
    await assert.rejects(apply(),{code:'ALREADY_REGISTERED'})
  })
  it('승인 시각이 일시 누락된 수납은 정상 응답이 오면 단 한 번만 수강 등록을 예약한다',async()=>{
    const {status}=await applyAndSend()
    assert.equal(await check(partial),'review')
    assert.equal(await poll(),'empty')
    assert.equal(await check(),'review')
    assert.equal(await check(approval()),'paid')
    assert.equal(await status(),'paid')
    assert.equal(await poll(),'empty')
    assert.deepEqual(await first(`SELECT (SELECT count(*) FROM regular27.lms_jobs) AS lms,
      (SELECT count(*) FROM regular27.roster_jobs) AS roster`),{lms:1,roster:1})
    assert.equal(sends,1)
  })
  it('자동 대조 소진 후 관리자가 다시 조회할 수 있고 단순 파기 응답으로 수납 흔적을 지우지 않는다',async()=>{
    await applyAndSend()
    for(let i=0;i<4;i++)assert.equal(await check(partial),'review')
    assert.equal(await check(),'empty')
    assert.equal(await post(action(await current(),'reread')),200)
    assert.equal(await check(destroyed),'review')
    assert.equal((await first('SELECT reason FROM regular27.bills')).reason,'amount')
    assert.deepEqual(await items(),[])
    await assert.rejects(apply(),{code:'BILL_REVIEW'})
  })
  for(const response of [{appr_state:'W'},{appr_state:'W',appr_num:'1234'},{appr_state:'C'},partial]){
    it('파기 재조회 시 승인·취소 증거 없는 미납만 재대조한다 '+JSON.stringify(response),async()=>{
      const {id,status}=await applyAndSend()
      await check(destroyed)
      const {bill_id:billId}=await first('SELECT bill_id FROM regular27.bills')
      assert.equal(await requestBillClosure(db,{registrationId:id,billId,requestKey:randomUUID(),checkedBy:'담당자',reason:'파기'}),true)
      replies.push(response)
      assert.equal(await verify(),'blocked')
      if(response.appr_state!=='W'||response.appr_num) {
        assert.deepEqual(await items(),[])
        return
      }
      const approval=action(await current(),'verify_destroyed')
      assert.equal(await post(approval),200)
      assert.equal(await post(approval),200)
      assert.equal(await status(),'review')
      replies.push(destroyed)
      assert.equal(await verify(),'closed')
      assert.equal(await status(),'closed')
      assert.notEqual((await apply()).id,id)
    })
  }
})

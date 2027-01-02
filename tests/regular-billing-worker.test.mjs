import {after, before, beforeEach, describe, it} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {PGlite} from '@electric-sql/pglite'
import {sendNextBill,pollNextPayment} from '../.regular-build/lib/regular/billing.js'
import {adminBoard,confirmOnsite,previewWeb,registerWeb,readReceiptStatus} from '../.regular-build/lib/regular/ledger.js'
import {run} from '../scripts/regular-billing.cjs'

const file='test_roster_for_regular_payments'
const origin='https://test.example.org'
const env={REGULAR27_SHEET_ID:file,REGULAR27_ORIGIN:origin,
  DAECHION_BILLING_CALLBACK_URL:origin+'/api/daechion/payssam/notification',
  PAYSSAM_API_KEY:'fixture-key',PAYSSAM_MEMBER:'fixture-member',PAYSSAM_MERCHANT:'fixture-merchant'}
const enabled={...env,REGULAR27_BILLING_ENABLED:'true',REGULAR27_PAYMENT_ENABLED:'true'}
const offer={year:2027,revision:randomUUID(),productId:'operon-2027',visible:true,webPublished:true,
  onlineTuition:10000,offlineTuition:24000,textbookFee:1000,sections:[
    {mode:'online',classId:'online',enabled:true,tenantId:'qa',lectureId:'11',lessonId:'1'},
    {mode:'offline',classId:'off',enabled:true,tenantId:'qa',campus:'검수관',schedule:'토',lectureIds:['11']}]}
const first={studentKey:'R27-008'}
const second={studentKey:'R27-009'}
const all={all:true}, recent={from:'2001-01-01T00:00:00Z'}
const at = () => new Date().toISOString()
const provider = (patch={}) => ({
  accountId:'qa', send:async()=> 'SENT',
  read:async billId=>({billId,state:'F',amountWon:11000,paidAt:at()}), ...patch,
})

describe('정규 첫 청구 작업자 중복·장애 격리',()=>{
  const db=new PGlite()
  let dbName
  const one=async (sql,params)=> (await db.query(sql,params)).rows[0]
  const forceDue=()=>db.query("UPDATE regular27.bills SET next_check=now() WHERE next_check IS NOT NULL")
  const stats=()=>one(`SELECT (SELECT count(*)::int FROM regular27.bills) AS bills,
    (SELECT count(*)::int FROM regular27.registrations) AS registrations,
    (SELECT count(*)::int FROM regular27.roster_jobs) AS jobs`)
  const submit=async(n=1,classId='online',payerPhone=undefined)=>{
    const student={name:'검수 학생 '+n,studentPhone:'0100000300'+n}
    const req={student,classId,payerPhone}
    const {snapshot}=await previewWeb(db,req)
    const key=randomUUID()
    const repeat=()=>registerWeb(db,key,req,snapshot,{productId:offer.productId,version:offer.revision,agreed:true})
    const {id}=await repeat()
    return {id,student,repeat,status:()=>readReceiptStatus(db,key,snapshot)}
  }
  before(async()=>{
    for(const file of ['001_initial.sql','002_billing.sql','003_lms.sql'])
      await db.exec(readFileSync(new URL('../db/regular/'+file,import.meta.url),'utf8'))
    // This 003 fixture tests the billing CLI independently of the LMS. The
    // real 018 worker, views and role boundaries run in regular-lms-safeguards.
    await db.exec(`CREATE VIEW regular27.lms_source_check AS SELECT false AS missing;
      CREATE VIEW regular27.lms_bill_ready AS SELECT id AS registration_id FROM regular27.registrations;`)
    dbName=(await one('SELECT current_database() AS name')).name
  })
  after(async()=>db.close())
  beforeEach(async()=>{
    await db.exec('TRUNCATE regular27.students CASCADE')
    await db.query('UPDATE regular27.intake SET roster_imported_at=now(),roster_file=$1,next_number=8,offer=$2',
      [file,JSON.stringify(offer)])
  })

  it('실행 설정과 명단·접수 번호를 대조하고, 검사는 외부 호출을 하지 않는다',async()=>{
    const {id}=await submit()
    const sent=[]
    const deps={withClient:fn=>fn(db),async fetcher(url,init) {
      assert.equal(new URL(url).pathname,'/if/bill/send')
      const {bill}=JSON.parse(init.body)
      sent.push(bill)
      return Response.json({code:'0000',bill_id:bill.bill_id})
    }}
    const send=['send-one',dbName,first.studentKey,id]
    assert.equal((await run(['check',dbName],env,deps)).rosterReady,true)
    await assert.rejects(run(send,env,deps),/PAYMENT_DISABLED/)
    await assert.rejects(run(send,{...enabled,REGULAR27_BILLING_ENABLED:'false'},deps),/BILLING_DISABLED/)
    await assert.rejects(run(send.slice(0,3),enabled,deps),/INVALID_COMMAND/)
    await assert.rejects(run(['worker',dbName],enabled,deps),/LOOP_DISABLED/)
    await assert.rejects(run(['worker',dbName],{...enabled,REGULAR27_BILLING_LOOP_ENABLED:'true'},deps),/START_TIME_REQUIRED/)
    await assert.rejects(run(['check','different'],env,deps),/DATABASE_MISMATCH/)
    await assert.rejects(run(send,{...enabled,REGULAR27_SHEET_ID:file+'_other'},deps),/ROSTER_FILE_MISMATCH/)
    await assert.rejects(run(send,{...enabled,REGULAR27_ORIGIN:'https://other.example.org'},deps),/INVALID_BILLING_CALLBACK/)
    assert.equal((await run([...send.slice(0,3),randomUUID()],enabled,deps)).dispatch,'empty')
    assert.equal(sent.length,0)
    assert.equal((await run(send,enabled,deps)).dispatch,'sent')
    assert.equal((await run(send,enabled,deps)).dispatch,'empty')
    assert.equal(sent.length,1)
  })

  it('단건 조회 명령은 지정한 접수 번호를 유지하고 잘못된 번호를 무시하지 않는다',async()=>{
    const {id}=await submit()
    const calls=[]
    const deps={withClient:fn=>fn(db),async fetcher(url,init){
      const path=new URL(url).pathname
      calls.push(path)
      const body=JSON.parse(init.body)
      return Response.json({code:'0000',bill_id:body.bill?.bill_id??body.bill_id,appr_state:'W'})
    }}
    const poll=['poll-one',dbName,first.studentKey]
    assert.equal((await run(['send-one',dbName,first.studentKey,id],enabled,deps)).dispatch,'sent')
    await forceDue()
    await assert.rejects(run([...poll,'incorrect'],enabled,deps),/INVALID_COMMAND/)
    assert.equal((await run([...poll,randomUUID()],enabled,deps)).payment,'empty')
    assert.deepEqual(calls,['/if/bill/send'])
    assert.equal((await run([...poll,id],enabled,deps)).payment,'waiting')
    await forceDue()
    assert.equal((await run(poll,enabled,deps)).payment,'waiting')
    assert.deepEqual(calls,['/if/bill/send','/if/bill/read','/if/bill/read'])
  })

  it('학생이 같아도 접수 번호가 다르면 청구서를 조회하거나 작업을 선점하지 않는다',async()=>{
    const {id}=await submit()
    const p=provider()
    assert.equal(await sendNextBill(db,p,first),'sent')
    await forceDue()
    let calls=0
    const lookup=provider({async read(billId){calls++;return {state:'W',billId}}})
    assert.equal(await pollNextPayment(db,lookup,{...first,registrationId:randomUUID()}),'empty')
    assert.equal(calls,0)
    assert.equal((await one('SELECT check_token FROM regular27.bills')).check_token,null)
    assert.equal(await pollNextPayment(db,lookup,{...first,registrationId:id}),'waiting')
    assert.equal(calls,1)
  })

  it('첫 청구와 수납 조회가 각각 15분 늦으면 관리자에게만 표시하고 작업 재개 후 해제한다',async()=>{
    const order=await submit()
    const bill=async()=>(await adminBoard(db)).billing[0]
    await db.query("UPDATE regular27.registrations SET created_at=now()-interval '14 minutes'")
    assert.equal((await bill()).issue,null)
    await db.query("UPDATE regular27.registrations SET created_at=now()-interval '15 minutes'")
    assert.equal((await bill()).status,'queued')
    assert.equal((await bill()).delayed,true)
    assert.match((await bill()).issue,/청구가 시작되지/)
    assert.equal(await order.status(),'processing')
    assert.equal((await stats()).bills,0)
    assert.equal(await sendNextBill(db,provider(),first),'sent')
    assert.equal((await bill()).issue,null)
    await db.query("UPDATE regular27.bills SET check_token=gen_random_uuid(),next_check=now()+interval '1 minute',reserved_at=now()-interval '20 minutes'")
    assert.equal((await bill()).delayed,true)
    await db.query("UPDATE regular27.bills SET reserved_at=now()-interval '2 days',checked_at=now()-interval '61 minutes'")
    assert.equal((await bill()).delayed,undefined)
    await db.query("UPDATE regular27.bills SET next_check=now()-interval '15 minutes'")
    assert.match((await bill()).issue,/조회 예정/)
    assert.equal(await order.status(),'waiting')
    assert.equal(await pollNextPayment(db,provider(),all),'paid')
    assert.equal((await bill()).delayed,undefined)
    assert.equal((await bill()).issue,null)
    assert.equal((await stats()).bills,1)
  })

  it('반복 작업은 발송만 정지한 뒤에도 기존 건을 확인하고 다음 학생을 청구하지 않는다',async()=>{
    const paid=await submit(1)
    const calls=[]
    async function cycle(send) {
      const stop=new AbortController()
      const signal=AbortSignal.any([stop.signal,AbortSignal.timeout(4000)])
      await run(['worker',dbName],{...enabled,REGULAR27_BILLING_ENABLED:String(send),
        REGULAR27_BILLING_FROM:recent.from,REGULAR27_BILLING_LOOP_ENABLED:'true'},{
        withClient:fn=>fn(db),signal,
        async fetcher(url,init) {
          calls.push(new URL(url).pathname)
          const data=JSON.parse(init.body)
          stop.abort()
          return Response.json({code:'0000',bill_id:data.bill?.bill_id ?? data.bill_id,
            appr_state:'F',appr_price:'11000',appr_dt:at()})
        },
      })
    }
    await cycle(true)
    assert.equal(await paid.status(),'waiting')
    const queued=await submit(2)
    await forceDue()
    await cycle(false)
    assert.deepEqual(calls,['/if/bill/send','/if/bill/read'])
    assert.equal(await paid.status(),'paid')
    assert.equal(await queued.status(),'processing')
    assert.deepEqual(await stats(),{bills:1,registrations:2,jobs:1})
  })

  it('발송 중에 같은 학생의 웹 접수와 현장 확정을 다시 시도해도 중복 청구하지 않는다',async()=>{
    const {student,repeat}=await submit(1,'off')
    const {classes}=await adminBoard(db)
    let calls=0
    const nested=provider({send:async()=>{
      calls++
      assert.equal((await repeat()).duplicate,true)
      assert.equal(await sendNextBill(db,provider(),recent),'empty')
      await assert.rejects(confirmOnsite(db,randomUUID(),{student,classId:classes[0].classId,checkedBy:'검수',
        evidence:{kind:'roster',reference:'예시'}}),/BILL_REVIEW/)
      return 'SENT'
    }})
    assert.equal(await sendNextBill(db,nested,first),'sent')
    assert.equal(calls,1)
    assert.deepEqual(await stats(),{bills:1,registrations:1,jobs:0})
  })

  it('현장 전환 및 자동 발송 시작 이전의 접수는 건드리지 않는다',async()=>{
    const {student,status}=await submit(1,'off')
    const {classes}=await adminBoard(db)
    await confirmOnsite(db,randomUUID(),{student,classId:classes[0].classId,checkedBy:'검수',evidence:{kind:'roster',reference:'예시'}})
    assert.equal(await status(),'onsite')
    assert.equal(await sendNextBill(db,provider(),recent),'empty')
    await submit(2)
    assert.equal(await sendNextBill(db,provider(),{from:'2999-01-01T00:00:00Z'}),'empty')
    assert.deepEqual(await stats(),{bills:0,registrations:2,jobs:1})
  })

  it('손상된 첫 신청은 보류하고 다른 신청의 청구와 확인은 계속한다',async()=>{
    const a=await submit(), b=await submit(2)
    await db.query("UPDATE regular27.registrations SET tuition=tuition+1 WHERE id=$1",[a.id])
    const phones=[]
    const p=provider({send:async j=>{phones.push(j.recipientPhone);return 'SENT'}})
    assert.equal(await sendNextBill(db,p,first),'review')
    assert.equal(await sendNextBill(db,p,recent),'sent')
    assert.deepEqual(phones,[b.student.studentPhone])
    const board=(await adminBoard(db)).billing
    assert.equal(board.length,2)
    assert.doesNotMatch(JSON.stringify(board),/0100000|tenantId|accountId|guardianPhone|snapshot/)
    assert.equal(board.find(x=>x.studentKey===first.studentKey).billId,null)
    await forceDue()
    assert.equal(await pollNextPayment(db,p,all),'paid')
    assert.equal(await a.status(),'review')
    assert.equal(await b.status(),'paid')
  })

  it('단기간 같은 청구처로의 집중 접수는 저장 전 제한하고 접수 결과 재확인은 허용한다',async()=>{
    const payer='01000007000'
    const a=await submit(1,'online',payer)
    await submit(2,'online',payer)
    await submit(3,'online',payer)
    await assert.rejects(submit(4,'online',payer),/PAYER_BUSY/)
    assert.equal((await a.repeat()).duplicate,true)
    assert.equal((await stats()).registrations,3)
    await db.query("UPDATE regular27.registrations SET created_at=now()-interval '11 minutes'")
    await submit(4,'online',payer)
    assert.equal((await stats()).registrations,4)
  })

  it('다른 사업장으로 조회하지 않고 반복 장애를 표시하며 설정 복구 시 같은 청구를 확정한다',async()=>{
    const {status}=await submit()
    await sendNextBill(db,provider(),first)
    let reads=0
    await forceDue()
    const read=async()=>{reads++;throw Error('offline')}
    assert.equal(await pollNextPayment(db,provider({accountId:'other',read}),all),'uncertain')
    assert.equal(reads,0)
    assert.equal(await status(),'review')
    for(let i=0;i<3;i++){
      await forceDue()
      assert.equal(await pollNextPayment(db,provider({read}),all),'uncertain')
      assert.equal(await pollNextPayment(db,provider(),all),'empty')
    }
    assert.equal(reads,3)
    assert.equal(await status(),'review')
    await forceDue()
    assert.equal(await pollNextPayment(db,provider(),all),'paid')
    assert.equal(await status(),'paid')
    assert.deepEqual(await stats(),{bills:1,registrations:1,jobs:1})
  })

  it('만료된 조회 작업의 뒤늦은 승인 결과가 새 취소 판정을 덮어쓰지 않는다',async()=>{
    const {status}=await submit()
    await sendNextBill(db,provider(),first)
    await forceDue()
    const slow = provider({read:async billId=>{
      await forceDue()
      await pollNextPayment(db,provider({read:async()=>({billId,state:'C'})}),all)
      return {state:'F',billId,amountWon:11000,paidAt:at()}
    }})
    assert.equal(await pollNextPayment(db,slow,all),'stale')
    assert.equal(await status(),'review')
    assert.equal((await one('SELECT reason FROM regular27.bills')).reason,'cancelled')
    assert.equal(await pollNextPayment(db,provider(),first),'empty')
    assert.equal((await stats()).jobs,0)
  })

  for (const [reason,patch] of [['destroyed',{state:'D'}],['reference',{billId:'8'.repeat(20)}],
    ['time',{paidAt:'20000101000000'}],['time',{paidAt:'29990101000000'}],['time',{paidAt:null}]]) {
    it('승인 불가 응답을 보류한다 · '+JSON.stringify(patch),async()=>{
      await submit()
      await sendNextBill(db,provider(),first)
      await forceDue()
      const p=provider({read:async billId=>({billId,state:'F',amountWon:11000,paidAt:at(),...patch})})
      assert.equal(await pollNextPayment(db,p,all),'review')
      assert.equal((await one('SELECT reason FROM regular27.bills')).reason,reason)
      assert.equal((await stats()).jobs,0)
    })
  }

  it('발송 직후 중단된 건은 재발송 없이 조회하고 최초 미납 건 때문에 다음 수납을 놓치지 않는다',async()=>{
    await submit()
    await submit(2)
    const p=provider()
    await sendNextBill(db,p,first)
    await sendNextBill(db,p,second)
    await db.query("UPDATE regular27.bills SET phase='sending',sent_at=NULL,next_check=now()")
    assert.equal(await sendNextBill(db,p,recent),'empty')
    const delayed = provider({read:async billId=>({billId,state:'W'})})
    assert.equal(await pollNextPayment(db,delayed,all),'waiting')
    assert.equal(await pollNextPayment(db,p,all),'paid')
    assert.deepEqual(await stats(),{bills:2,registrations:2,jobs:1})
  })
})

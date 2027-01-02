import assert from 'node:assert/strict'
import {after,before,beforeEach,describe,it} from 'node:test'
import {randomUUID} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {PGlite} from '@electric-sql/pglite'
import {dispatchOneAlert} from '../.regular-build/lib/regular/alert-dispatch.js'
import {withDiscordBoard} from '../.regular-build/lib/regular/discord-store.js'
import {setRecoveryPaused} from '../.regular-build/lib/regular/recovery-admin.js'
import {makeOperon} from '../.regular-build/lib/regular/operon.js'
import {quoteWeb} from '../.regular-build/lib/regular/policy.js'
import {registerWeb} from '../.regular-build/lib/regular/ledger.js'
import {sendNextBill,pollNextPayment} from '../.regular-build/lib/regular/billing.js'

const db=new PGlite()
const sql=path=>readFileSync(new URL('../db/'+path+'.sql',import.meta.url),'utf8')
const manager='01000004101',director='01000004102'
const offer=makeOperon({
  onlineTuition:100000,offlineTuition:200000,textbookFee:20000,lectureId:'1',lessonId:'11',
  offlineLectureIds:['1'],classes:[{classId:'fri',campus:'일산',schedule:'금요일'}],
},{tenantId:'demo',lectures:[{id:'1',name:'강의',opened:true,lessons:[{id:'11',name:'첫 차시'}]}]},true)

async function paid(n=1) {
  const input={student:{name:'검수학생'+n,studentPhone:'0100000160'+n},classId:'online'}
  const {snapshot}=quoteWeb(offer,input)
  const {id}=await registerWeb(db,randomUUID(),input,snapshot,
    {productId:offer.productId,version:offer.revision,agreed:true})
  const payment={accountId:'merchant',send:async()=>'SENT',
    read:async billId=>({billId,state:'F',amountWon:120000,paidAt:new Date().toISOString()})}
  assert.equal(await sendNextBill(db,payment,{from:new Date(0).toISOString()}),'sent')
  await db.query('UPDATE regular27.bills SET next_check=now() WHERE registration_id=$1',[id])
  assert.equal(await pollNextPayment(db,payment,{all:true}),'paid')
  return id
}
const issue=()=>db.query("UPDATE regular27.lms_jobs SET state='review',issue='auth'")
const recipients=(registration,error)=>db.query(`UPDATE regular27.alert_settings
  SET registration_phone=$1,registration_since=CASE WHEN $1::text IS NOT NULL THEN now() END,
      error_phone=$2,error_since=CASE WHEN $2::text IS NOT NULL THEN now() END`,[registration,error])
  .then(()=>db.exec('UPDATE regular27.alert_settings SET registration_verified=registration_phone IS NOT NULL,error_verified=error_phone IS NOT NULL'))
const deliveries=async()=>(await db.query('SELECT * FROM regular27.alert_deliveries ORDER BY started_at')).rows
const provider=()=>({
  calls:[],ready:{registration:true,error:true},
  async send(job){this.calls.push(job);return {accepted:true,messageId:randomUUID()}},
})
async function step(sender) {
  await db.exec('SET ROLE regular27_notices')
  try{return await dispatchOneAlert(db,sender)}
  finally{await db.exec('RESET ROLE')}
}

describe('운영 알림톡 발송 예약',()=>{
  before(async()=>{
    for(const file of ['001_initial','002_billing','003_lms','004_discord','005_welcome','006_recovery',
      '007_admin_edits','008_manual_lms','009_external_paid','010_products','011_operational_alerts',
      '012_access_checks','013_bill_closure','014_delivery_checks','015_incident_times','016_recipient_verification'])
      await db.exec(sql('regular/'+file))
    await db.exec(sql('regular-ops/alert-candidates'))
    await db.exec(`CREATE ROLE regular27_lms;
      CREATE ROLE regular27_notices;
      GRANT USAGE ON SCHEMA regular27 TO regular27_notices`)
    await db.exec(sql('regular-ops/alert-roles'))
  })
  after(()=>db.close())
  beforeEach(async()=>{
    await db.exec(`TRUNCATE regular27.students CASCADE;
      UPDATE regular27.alert_settings SET worker_seen_at=now()-interval '2 hours',
        registration_ready=false,error_ready=false`)
    await recipients(null,null)
    await db.query("UPDATE regular27.intake SET offer=$1,roster_file='demo',roster_imported_at=now(),next_number=8",
      [JSON.stringify(offer)])
  })

  it('두 번호가 없으면 중단하고 번호를 등록하기 전 결제 건은 발송하지 않는다',async()=>{
    const sender=provider()
    await paid()
    assert.equal(await step(sender),'disabled')
    await recipients(manager,null)
    await db.exec("UPDATE regular27.alert_settings SET registration_since=now()+interval '1 minute'")
    assert.equal(await step(sender),'empty')
    assert.equal(sender.calls.length,0)
    assert.deepEqual(await deliveries(),[])
  })

  it('심사 대기 중인 종류는 예약하지 않고 사용할 수 있는 종류만 지정 번호로 보낸다',async()=>{
    const sender=provider()
    sender.ready.registration=false
    await recipients(manager,director)
    await paid()
    assert.equal(await step(sender),'empty')
    assert.deepEqual(await deliveries(),[])
    const {rows:[status]}=await db.query(`SELECT worker_seen_at>now()-interval '1 minute' AS fresh,
      registration_ready,error_ready FROM regular27.alert_settings`)
    assert.deepEqual(status,{fresh:true,registration_ready:false,error_ready:true})
    await issue()
    assert.equal(await step(sender),'accepted')
    assert.equal(sender.calls[0].candidate.stage,'lms')
    assert.equal(sender.calls[0].phone,director)
    sender.ready.registration=true
    assert.equal(await step(sender),'accepted')
    assert.equal(sender.calls[1].candidate.kind,'registration')
    assert.equal(sender.calls[1].phone,manager)
    assert.equal(await step(sender),'empty')
  })

  it('같은 번호로 등록과 오류를 각각 한 번 보내고 수신자가 바뀌어도 재발송하지 않는다',async()=>{
    const sender=provider()
    await recipients(manager,manager)
    await paid()
    await issue()
    assert.equal(await step(sender),'accepted')
    assert.equal(await step(sender),'accepted')
    await db.query('UPDATE regular27.alert_settings SET registration_phone=$1,error_phone=$1',[director])
    assert.equal(await step(sender),'disabled')
    await db.exec('UPDATE regular27.alert_settings SET registration_verified=true,error_verified=true')
    assert.equal(await step(sender),'empty')
    assert.deepEqual(sender.calls.map(x=>x.phone),[manager,manager])
    assert.deepEqual(sender.calls.map(x=>x.candidate.kind).sort(),['error','registration'])
    const rows=await deliveries()
    assert.equal(rows.length,2)
    assert.equal(new Set(rows.map(r=>r.receipt_id)).size,2)
    for(const job of sender.calls) assert.ok(rows.some(r=>r.receipt_id===job.receiptId && r.state==='accepted'))
    assert.doesNotMatch(JSON.stringify(rows),/검수학생|01000004101|01000001601/)
  })

  it('과거 결제 이후 새 오류만 수신하고 해결 후 재발하면 다시 한 번 알린다',async()=>{
    const id=await paid()
    const s=provider()
    await db.query("UPDATE regular27.registrations SET confirmed_at=now()-interval '2 hours'")
    await db.query(`INSERT INTO regular27.discord_links(registration_id,state,discord_id,bound_at,invite_requested)
      VALUES($1,'invite','123456789012345678',now()-interval '1 hour',false)`,[id])
    await recipients(null,director)
    await db.query("INSERT INTO regular27.card_checks(registration_id,status,shipping,reason) VALUES($1,'review','pending','duplicate')",[id])
    await db.query("UPDATE regular27.discord_links SET state='review',issue='room'")
    assert.equal(await step(s),'accepted')
    assert.equal(await step(s),'accepted')
    assert.deepEqual(s.calls.map(j=>j.candidate.stage).sort(),['cards','discord'])
    await db.exec(`UPDATE regular27.card_checks SET checked_at=now();
      UPDATE regular27.discord_links SET last_check=now()`)
    assert.equal(await step(s),'empty')
    // Both the repair and recurrence happen between worker polls.
    await db.exec(`UPDATE regular27.card_checks SET status='submitted',shipping='provided',reason=NULL;
      UPDATE regular27.card_checks SET status='review',shipping='pending',reason='duplicate'`)
    assert.equal(await step(s),'accepted')
    assert.equal(await step(s),'empty')
    assert.equal(s.calls[2].candidate.stage,'cards')
    await recipients(null,manager)
    assert.equal(await step(s),'empty')
  })

  it('관리방 초대 발급 중단은 알리고 정상적인 초대 수락 대기는 제외한다',async()=>{
    const id=await paid()
    const s=provider()
    await recipients(null,director)
    await db.query("UPDATE regular27.alert_settings SET error_since=now()-interval '1 hour'")
    await db.query(`INSERT INTO regular27.discord_links(registration_id,state,discord_id,bound_at,invite_requested,invite_code,invite_until)
      VALUES($1,'invite','123456789012345678',now()-interval '1 hour',false,'test',now()-interval '1 minute')`,[id])
    assert.equal(await step(s),'empty')
    await db.query("UPDATE regular27.discord_links SET invite_requested=true,next_try=now()")
    const status=async()=>(await withDiscordBoard(db,[{id}]))[0].discord.status
    assert.equal(await status(),'invite_pending')
    assert.equal(await step(s),'empty')
    await db.query("UPDATE regular27.discord_links SET invite_started_at=now()-interval '30 minutes'")
    await db.query("UPDATE regular27.discord_links SET last_check=now(),next_try=now()")
    assert.equal(await status(),'invite_delayed')
    assert.equal(await step(s),'accepted')
    assert.equal(s.calls[0].candidate.stage,'discord')
    assert.equal(await step(s),'empty')
    await db.query("UPDATE regular27.discord_links SET invite_code='new',invite_until=now()+interval '10 minutes',invite_requested=false")
    assert.equal(await status(),'invite')
    assert.equal((await db.query("SELECT invite_started_at FROM regular27.discord_links")).rows[0].invite_started_at,null)
    assert.equal(await step(s),'empty')
    await db.query("UPDATE regular27.discord_links SET invite_until=now()-interval '1 minute',invite_requested=true")
    await db.query("UPDATE regular27.discord_links SET invite_started_at=now()-interval '25 minutes'")
    const {rows:[reg]}=await db.query('SELECT student_key FROM regular27.registrations')
    await setRecoveryPaused(db,id,reg.student_key,true)
    await setRecoveryPaused(db,id,reg.student_key,false)
    assert.equal(await step(s),'empty')
    assert.equal(await status(),'invite_expired')
  })

  it('카드 전체 조회 중단은 학생별로 반복하지 않고 한 번만 알린다',async()=>{
    await recipients(null,director)
    const s=provider()
    await paid(1)
    await paid(2)
    await db.exec(`UPDATE regular27.alert_settings SET error_since=now()-interval '2 hours';
      INSERT INTO regular27.card_checks(registration_id,status,shipping,checked_at)
      SELECT id,'missing','pending',now()-interval '1 hour' FROM regular27.registrations;
      UPDATE regular27.card_sync SET failed=true`)
    assert.equal(await step(s),'accepted')
    assert.equal(s.calls[0].candidate.stage,'cardSync')
    assert.equal(await step(s),'empty')
    await db.query("UPDATE regular27.card_checks SET checked_at=now()")
    assert.equal(await step(s),'empty')
    await db.query("UPDATE regular27.card_checks SET checked_at=now()-interval '18 minutes'")
    assert.equal(await step(s),'accepted')
    assert.equal(await step(s),'empty')
  })

  it('이전 작업이 발송 예약 후 멈춘 경우 자동 재발송하지 않는다',async()=>{
    const sender=provider()
    await recipients(manager,null)
    const id=await paid()
    await db.query(`INSERT INTO regular27.alert_deliveries
      (registration_id,kind,stage,event_key,receipt_id,state,started_at)
      VALUES($1,'registration','paid','paid',$2,'sending',now()-interval '1 hour')`,[id,randomUUID()])
    await step(sender)
    assert.equal(await step(sender),'empty')
    assert.equal(sender.calls.length,0)
    assert.equal((await deliveries()).length,1)
  })

  for(const failure of ['exception','missingId','rejected']) it('결과 미확인 건은 보류하고 다음 학생 발송을 계속한다 · '+failure,async()=>{
    const sender=provider()
    await recipients(manager,null)
    await paid(1)
    await paid(2)
    const send=sender.send.bind(sender)
    sender.send=async job=>{
      if(sender.calls.length) return send(job)
      sender.calls.push(job)
      if(failure==='exception')throw Error('unconfirmed')
      return {accepted:failure==='missingId'}
    }
    assert.equal(await step(sender),'review')
    assert.equal(await step(sender),'accepted')
    assert.equal(await step(sender),'empty')
    assert.equal(sender.calls.length,2)
    assert.notEqual(sender.calls[0].candidate.registrationId,sender.calls[1].candidate.registrationId)
    assert.deepEqual((await deliveries()).map(r=>r.state).sort(),['accepted','review'])
  })
})

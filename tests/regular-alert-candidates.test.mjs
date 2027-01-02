import assert from 'node:assert/strict'
import {after,before,beforeEach,describe,it} from 'node:test'
import {randomUUID} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {PGlite} from '@electric-sql/pglite'
import {alertCandidates} from '../.regular-build/lib/regular/alert-candidates.js'
import {makeOperon} from '../.regular-build/lib/regular/operon.js'
import {quoteWeb} from '../.regular-build/lib/regular/policy.js'
import {adminClasses,confirmOnsite,registerWeb} from '../.regular-build/lib/regular/ledger.js'
import {sendNextBill,pollNextPayment} from '../.regular-build/lib/regular/billing.js'

const sql=path=>readFileSync(new URL('../db/'+path+'.sql',import.meta.url),'utf8')
const db=new PGlite()
const from=new Date(0)
const student={name:'모의학생',studentPhone:'01000008901'}
const offer=makeOperon({
  onlineTuition:150000,offlineTuition:200000,textbookFee:10000,lectureId:'21',lessonId:'211',
  offlineLectureIds:['21'],classes:[{classId:'sat',campus:'대치',schedule:'토요일'}],
},{tenantId:'test-school',lectures:[{id:'21',name:'정규',opened:true,lessons:[{id:'211',name:'첫 차시'}]}]},true)
const payment={
  accountId:'test-merchant',send:async()=>'SENT',
  read:async billId=>({billId,state:'F',amountWon:160000,paidAt:new Date().toISOString()}),
}
async function apply() {
  const input={student,classId:'online'}
  const {snapshot}=quoteWeb(offer,input)
  return registerWeb(db,randomUUID(),input,snapshot,{productId:offer.productId,version:offer.revision,agreed:true})
}
async function confirm() {
  await apply()
  assert.equal(await sendNextBill(db,payment,{from:from.toISOString()}),'sent')
  await db.query('UPDATE regular27.bills SET next_check=now()')
  assert.equal(await pollNextPayment(db,payment,{all:true}),'paid')
}
async function candidates(registrationSince=from,errorSince=from){
  await db.exec('SET ROLE regular27_notices')
  try{return await alertCandidates(db,{registrationSince,errorSince})}
  finally{await db.exec('RESET ROLE')}
}
async function issues(){return (await candidates(null)).map(r=>r.eventKey).sort()}

describe('정규반 운영 알림 대상',()=>{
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
    await db.exec('TRUNCATE regular27.students CASCADE')
    await db.query("UPDATE regular27.intake SET offer=$1,roster_file='test',roster_imported_at=now(),next_number=8",
      [JSON.stringify(offer)])
  })

  it('웹 승인만 등록 알림을 만들고 비활성·설정 이전 건을 제외한다',async()=>{
    await confirm()
    const [paid]=await candidates()
    assert.equal(paid.kind,'registration')
    assert.equal(paid.stage,'paid')
    assert.equal(paid.studentName,student.name)
    assert.equal(paid.studentPhone,student.studentPhone)
    assert.equal(paid.guardianPhone,'')
    assert.equal(paid.campus,'온라인')
    assert.deepEqual(await candidates(null,null),[])
    assert.deepEqual(await candidates(new Date(Date.now()+60000)),[])
    assert.deepEqual(await candidates(from,null),[paid])
    assert.deepEqual(await candidates(),[paid])
    await db.exec('SET ROLE regular27_notices')
    try {
      await assert.rejects(db.query('SELECT * FROM regular27.registrations'), {code:'42501'})
      await assert.rejects(db.query('SELECT invite_code FROM regular27.discord_links'), {code:'42501'})
    } finally { await db.exec('RESET ROLE') }
  })

  it('미발송 정체, 기한이 지난 수납 조회, 연속 조회 실패와 정상 미납을 구분한다',async()=>{
    await apply()
    assert.deepEqual(await candidates(),[])
    await db.query("UPDATE regular27.registrations SET created_at=now()-interval '16 minutes'")
    assert.deepEqual(await issues(),['billing:delayed'])
    assert.deepEqual(await candidates(null,new Date(Date.now()-2000)),[])
    await sendNextBill(db,payment,{from:from.toISOString()})
    assert.deepEqual(await candidates(),[])
    await db.query("UPDATE regular27.bills SET next_check=now()-interval '16 minutes'")
    assert.deepEqual(await issues(),['payment:delayed'])
    await db.query("UPDATE regular27.bills SET phase='uncertain',reason='read_failed',read_failures=3")
    assert.deepEqual(await issues(),['payment:read_failed'])
    await db.query("UPDATE regular27.bills SET phase='review',reason='amount',next_check=NULL")
    assert.deepEqual(await issues(),['payment:amount'])
  })

  it('현장 등록은 오류만 알리고 정상 수동 처리와 중복 태그 오류는 제외한다',async()=>{
    const {classes}=await adminClasses(db)
    await confirmOnsite(db,randomUUID(),{student:{...student,guardianPhone:'01000008902'},
      classId:classes[0].classId,manualAccess:true,checkedBy:'검수',evidence:{kind:'external',reference:'수납 확인'}})
    assert.deepEqual(await candidates(),[])
    await db.exec(`UPDATE regular27.lms_jobs SET state='review',issue='auth',tag_state='review',tag_updated_at=now()`)
    const only=await candidates()
    assert.deepEqual(only.map(x=>x.eventKey),['lms:auth'])
    assert.equal(only[0].guardianPhone,'01000008902')
    assert.equal(only[0].campus,'대치')
    await db.exec(`UPDATE regular27.lms_jobs SET state='manual',issue=NULL,student_id=99,linked_at=now(),finished_at=now()`)
    assert.deepEqual(await issues(),['tag:review'])
    await db.exec(`UPDATE regular27.lms_jobs SET tag_state='pending',
      tag_updated_at=now()-interval '12 minutes',finished_at=now()-interval '12 minutes'`)
    assert.deepEqual(await issues(),['tag:delayed'])
    await db.query("UPDATE regular27.lms_jobs SET tag_state='done'")
    assert.deepEqual(await candidates(),[])
  })

  it('명단·대치온·첫 안내·학생카드 지연을 감지하고 정상 대기 상태는 제외한다',async()=>{
    await confirm()
    await db.exec(`UPDATE regular27.registrations SET confirmed_at=now()-interval '16 minutes';
      UPDATE regular27.roster_jobs SET next_try=now()-interval '16 minutes';
      UPDATE regular27.lms_jobs SET next_try=now()-interval '16 minutes'`)
    assert.deepEqual(await issues(),['cards:delayed','lms:delayed','roster:delayed','welcome:delayed'])
    await db.exec(`INSERT INTO regular27.discord_links(registration_id) SELECT id FROM regular27.registrations;
      INSERT INTO regular27.card_checks(registration_id,status,shipping)
      SELECT id,'missing','pending' FROM regular27.registrations;
      UPDATE regular27.roster_jobs SET state='review';
      UPDATE regular27.lms_jobs SET next_try=now()+interval '1 minute'`)
    assert.deepEqual(await issues(),['roster:review'])
    await db.exec(`UPDATE regular27.roster_jobs SET state='synced',synced_at=now();
      UPDATE regular27.card_checks SET status='review',reason='duplicate'`)
    assert.deepEqual(await issues(),['cards:duplicate'])
    await db.query("UPDATE regular27.card_checks SET status='submitted',shipping='incomplete',reason=NULL")
    assert.deepEqual(await issues(),[])
  })

  it('발송 응답 미확인, 재발급 지연, 개인방 오류를 구별하고 초대 대기·의도적인 중지는 제외한다',async()=>{
    await confirm()
    await db.exec(`INSERT INTO regular27.discord_links(registration_id) SELECT id FROM regular27.registrations;
      INSERT INTO regular27.welcome_messages(registration_id,receipt_id,state,reserved_at)
      SELECT id,gen_random_uuid(),'sending',now()-interval '3 minutes' FROM regular27.registrations`)
    assert.deepEqual(await issues(),['welcome:unconfirmed'])
    const id=randomUUID()
    await db.query(`INSERT INTO regular27.discord_reissues(receipt_id,registration_id,generation,recipient_hash,state,requested_at)
      SELECT $1,id,1,'hash','queued',now()-interval '6 minutes' FROM regular27.registrations`,[id])
    assert.deepEqual(await issues(),['reissue:'+id])
    await db.query(`UPDATE regular27.discord_links SET state='invite',discord_id='123456789012345678',
      bound_at=now()-interval '1 hour',invite_requested=false,next_try=NULL`)
    assert.deepEqual(await issues(),[])
    await db.query("UPDATE regular27.discord_links SET state='checking',last_check=now(),next_try=now()")
    assert.deepEqual(await issues(),[])
    await db.query("UPDATE regular27.discord_links SET check_started_at=now()-interval '16 minutes'")
    assert.deepEqual(await issues(),['discord:delayed'])
    await db.query("UPDATE regular27.discord_links SET state='creating',next_try=now()-interval '16 minutes'")
    assert.deepEqual(await issues(),['discord:delayed'])
    await db.query("UPDATE regular27.discord_links SET state='review',issue='room',next_try=NULL")
    assert.deepEqual(await issues(),['discord:room'])
    await db.query('INSERT INTO regular27.discord_pauses(registration_id) SELECT id FROM regular27.registrations')
    assert.deepEqual(await issues(),[])
  })
})

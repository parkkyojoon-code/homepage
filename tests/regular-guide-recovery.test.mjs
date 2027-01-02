import {after,before,beforeEach,describe,it} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {readdirSync,readFileSync} from 'node:fs'
import {PGlite} from '@electric-sql/pglite'
import {adminClasses,confirmOnsite} from '../.regular-build/lib/regular/ledger.js'
import {requestDiscordReissue,runNextReissue} from '../.regular-build/lib/regular/discord-reissue.js'
import {runNextWelcome} from '../.regular-build/lib/regular/welcome.js'
import {withFollowupBoard} from '../.regular-build/lib/regular/followup.js'
import {checkNextDelivery} from '../.regular-build/lib/regular/delivery-checks.js'

const db=new PGlite()
const read=p=>readFileSync(new URL('../db/'+p,import.meta.url),'utf8')
const student={name:'가상학생',studentPhone:'01000000001',guardianPhone:'01000000002'}
const cfg={origin:'https://pkjmath.com',sheetId:'fixture',notionUrl:'https://example.notion.site/guide-0123456789abcdef0123456789abcdef'}
const offer={year:2027,revision:randomUUID(),productId:'operon-2027',visible:true,webPublished:true,
  onlineTuition:10000,offlineTuition:20000,textbookFee:1000,sections:[
    {mode:'online',classId:'online',enabled:true,tenantId:'fixture',lectureId:'10',lessonId:'20'},
    {mode:'offline',classId:'sat',enabled:true,tenantId:'fixture',campus:'대치',schedule:'토요일',lectureIds:['10']},
  ]}
const messages=[]
const sender={async send(message){messages.push(message);return {accepted:true,messageId:randomUUID()}}}
async function worker(fn){
  await db.exec('SET ROLE regular27_notices')
  try{return await fn()}finally{await db.exec('RESET ROLE')}
}
async function start(offline=false){
  const classes=await adminClasses(db)
  const classId=offline?classes.classes[0].classId:classes.onlineClass.classId
  const {registration}=await confirmOnsite(db,randomUUID(),{classId,student,noticePhone:student.guardianPhone,
    checkedBy:'담당',evidence:{kind:'external',reference:'테스트'},manualAccess:false})
  const accepted=await worker(()=>runNextWelcome(db,sender,cfg,{from:'2000-01-01T00:00:00Z'},
    async()=>new Response(null,{status:204,headers:{'X-Regular-Welcome':'ready-v1'}})))
  assert.equal(accepted,'accepted')
  return registration.id
}
async function observe(channel,code){
  const table=channel==='welcome'?'welcome_messages':'discord_reissues'
  const {rows:[record]}=await db.query('UPDATE regular27.'+table+
    " SET finished_at=now()-interval '20 minutes' WHERE state='accepted' RETURNING message_id,receipt_id")
  const {message_id:messageId,receipt_id}=record
  await db.exec("UPDATE regular27.delivery_monitor SET enabled_at=now()-interval '1 day'")
  return worker(()=>checkNextDelivery(db,{apiKey:'qa',apiSecret:'qa'},async()=>code?
    Response.json({messageList:{[messageId]:{status:'COMPLETE',statusCode:code,messageId,type:'ATA',
      replacement:false,customFields:{pkjmathReceiptId:receipt_id}}}}):new Response(null,{status:503})))
}
const warnings=async()=>(await db.query("SELECT problem FROM regular27.alert_candidates WHERE stage='welcome'")).rows.map(r=>r.problem)
async function reissue(provider=sender){
  await db.exec("UPDATE regular27.discord_reissues SET requested_at=requested_at-interval '6 minutes'")
  await requestDiscordReissue(db,cfg,{name:student.name,studentPhone:student.studentPhone})
  return worker(()=>runNextReissue(db,provider,cfg))
}
describe('첫 안내와 디스코드 재발급 구분',()=>{
  before(async()=>{
    for(const file of readdirSync(new URL('../db/regular/',import.meta.url)).sort())
      if(/^\d{3}_.*\.sql$/.test(file))await db.exec(read('regular/'+file))
    await db.exec(`CREATE SCHEMA daechion_orders; CREATE SCHEMA daechion_automation;
      CREATE TABLE daechion_orders.phone_claims(phone text);
      CREATE TABLE daechion_automation.identity_phone_claims(phone text);
      CREATE TABLE daechion_automation.browser_sessions(tenant_id text,seed_fingerprint text,state_ciphertext text,revision int,updated_at timestamptz);
      CREATE ROLE regular27_lms; CREATE ROLE regular27_billing; CREATE ROLE regular27_cards;
      CREATE ROLE regular27_notices; CREATE ROLE regular27_discord; CALL regular27.refresh_lms_claim_sources();`)
    for(const name of ['worker-roles','product-roles','alert-candidates','alert-roles','welcome-recovery-roles'])
      await db.exec(read('regular-ops/'+name+'.sql'))
  })
  beforeEach(async()=>{
    messages.length=0
    await db.exec('TRUNCATE regular27.students,regular27.delivery_checks CASCADE')
    await db.query('UPDATE regular27.intake SET offer=$1,roster_file=$2,roster_imported_at=now(),next_number=8',[JSON.stringify(offer),cfg.sheetId])
  })
  after(()=>db.close())
  for(const kind of ['online','offline'])it(kind+' 최초 전송 실패 시 학생 요청 한 번으로 전체 안내, 전송 결과 확인 후 경고 해제',async()=>{
    const id=await start(kind==='offline')
    assert.equal(await observe('welcome','3020'),'failed')
    assert.deepEqual(await warnings(),['failed'])
    assert.equal(await reissue(),'accepted')
    assert.equal(messages.length,2)
    assert.equal(messages[1].kind,kind)
    assert.equal(messages[1].notionUrl,cfg.notionUrl)
    assert.equal(messages[1].phone,student.guardianPhone)
    assert.equal(messages[1].studentLabel,'가*생')
    assert.notEqual(messages[0].token,messages[1].token)
    assert.deepEqual(await warnings(),['failed'])
    assert.equal((await withFollowupBoard(db,[{id}]))[0].welcome.status,'review')
    assert.equal(await observe('reissue','4000'),'delivered')
    assert.deepEqual(await warnings(),[])
    assert.equal((await withFollowupBoard(db,[{id}]))[0].welcome.status,'restored')
    assert.equal(await reissue(),'accepted')
    assert.equal(messages[2].kind,'reissue')
  })
  it('최초 수신 결과가 불명확하면 링크만 발급하고 안내 확인을 유지한다',async()=>{
    await start()
    assert.equal(await observe('welcome',null),'timeout')
    assert.equal(await reissue(),'accepted')
    assert.equal(messages[1].kind,'reissue')
    assert.deepEqual(await warnings(),['timeout'])
  })
  it('전체 안내 전송 응답이 끊기면 후속 요청으로 같은 안내를 자동 반복하지 않는다',async()=>{
    await start()
    await observe('welcome','3020')
    assert.equal(await reissue({send:async job=>{messages.push(job);throw Error('lost')}}),'review')
    assert.equal(await reissue(),'accepted')
    assert.deepEqual(messages.map(m=>m.kind),['online','online','reissue'])
    assert.deepEqual(await warnings(),['failed'])
  })
})

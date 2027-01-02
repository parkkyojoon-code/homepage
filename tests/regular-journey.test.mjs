import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {fixture,target} from '../.regular-build/tests/regular-fixture.js'
import {regularAdmin} from '../.regular-build/lib/regular/admin-http.js'
import {operonStudent} from '../.regular-build/lib/regular/operon-http.js'
import {makeOperon} from '../.regular-build/lib/regular/operon.js'
import {sendNextBill,pollNextPayment} from '../.regular-build/lib/regular/billing.js'
import {runNextLms} from '../.regular-build/lib/regular/lms.js'
import {rosterTargets,seedJanuary,syncOne} from '../.regular-build/lib/regular/worker.js'
import {run as followup} from '../scripts/regular-followup.cjs'
import {cardFixture} from '../workers/regular/qa/cards-fixture.cjs'
import {runNextWelcome} from '../.regular-build/lib/regular/welcome.js'
import {openDiscord} from '../.regular-build/lib/regular/discord-store.js'

// Locally use an in-memory DB. The network-disabled CI container starts a
// second, disposable database for this test. Never accept a connection URL.
async function database(t){
  let db
  if(process.env.REGULAR27_QA_SOCKET==='journey'){
    assert.equal(process.env.RAILWAY_SERVICE_NAME,'regular27-cards-check')
    const {default:pg}=await import('pg')
    db=new pg.Client({host:'/tmp',port:5432,user:'postgres',database:'regular27_journey',ssl:false})
    await db.connect()
    t.after(()=>db.end())
    const {rows:[identity]}=await db.query('SELECT current_database() AS name,inet_server_addr() AS remote')
    assert.deepEqual(identity,{name:'regular27_journey',remote:null})
  }else{
    const {PGlite}=await import('@electric-sql/pglite')
    db=new PGlite()
    t.after(()=>db.close())
  }
  for(const name of ['001_initial','002_billing','003_lms','004_discord','005_welcome','006_recovery','007_admin_edits','008_manual_lms','009_external_paid','017_roster_writes']){
    const sql=readFileSync(new URL('../db/regular/'+name+'.sql',import.meta.url),'utf8')
    if(db.exec)await db.exec(sql)
    else await db.query(sql)
  }
  return db
}

const origin='https://regular.example.test'
const tenantId='qa-tenant'
const lessons=[{id:201,name:'1~4주'},{id:202,name:'5~8주'}]
const course={id:101,name:'검수 정규반',opened:true,weeklyLectures:lessons}
const online={name:'가상온라인',studentPhone:'01000002001',guardianPhone:'01000003001'}
const classroom={name:'가상현강',studentPhone:'01000002002',guardianPhone:null}
const onsite={name:'가상현장',studentPhone:'01000002003',guardianPhone:'01000003003'}
const settings={onlineTuition:400000,offlineTuition:800000,textbookFee:39000,
  lectureId:'101',lessonId:'201',offlineLectureIds:['101'],
  classes:[{classId:'sat',campus:'대치',schedule:'검수용 토요일'}]}

function externalServices(){
  const bills=[],profiles=[],enrolled=[],accessed=[],lookups=[]
  const payment={accountId:'qa',
    async send(payload){bills.push({...payload,state:'W'});return 'SENT'},
    async read(id){
      const bill=bills.find(b=>b.billId===id)
      return {state:bill.state,billId:id,amountWon:bill.amountWon,paidAt:bill.paidAt}
    },
  }
  const api={
    me:async()=>({tenantId}),lectures:async()=>[structuredClone(course)],
    async students(phone){
      lookups.push(phone)
      return profiles.filter(p=>p.studentPhoneNumber===phone||p.parentPhoneNumber===phone)
    },
    student:async id=>profiles.find(p=>p.id===id),
    async createStudent(input){
      const user={id:8001+profiles.length,name:input.name,active:true,studentPhoneNumber:input.studentPhone,
        parentPhoneNumber:input.guardianPhone??null,parentPhoneNumber2:null}
      profiles.push(user)
      return user
    },
    async enroll(lectureId,studentId){
      enrolled.push([lectureId,studentId])
      return {lectureId,studentId,enrolledWeeklyLectureIds:[201,202],alreadyEnrolledWeeklyLectureIds:[]}
    },
  }
  let busy=true
  const access={
    isAvailable:()=>true,refreshSession:async()=>({refreshed:true}),
    async ensureFirstLessonAccess(job){
      if(busy){busy=false;throw Error('CONTENT_SESSION_BUSY')}
      await job.beforeWrite()
      await job.recordEnrollment()
      const {lectureId,studentId,weeklyLectureId}=job
      accessed.push([lectureId,studentId,weeklyLectureId])
      return {lectureId,studentId,weeklyLectureIds:[weeklyLectureId],verified:true}
    },
    async ensureContentAccess(job){
      await job.beforeWrite()
      const {lectureId,studentId,weeklyLectureIds}=job
      accessed.push([lectureId,studentId,...weeklyLectureIds])
      return {lectureId,studentId,weeklyLectureIds,verified:true}
    },
  }
  return {ports:{payment,api,access,tenantId},bills,profiles,enrolled,accessed,lookups}
}

test('오페론 첫 등록 통합 검수 · 온라인·홈페이지 현강·현장 확정과 장애 복구',async t=>{
  const db=await database(t)
  const one=async(sql,args)=>(await db.query(sql,args)).rows[0]
  const dbName=(await one('SELECT current_database() AS name')).name
  // Approval on Feb 25 in Seoul, observed in March. Pin the simulated provider
  // timestamps as well as the local clock, since LMS re-reads the same receipt.
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2027-03-01T00:30:00+09:00')})
  const sheets=fixture(12)
  const map=Object.fromEntries(sheets.info.slice(1).map((s,i)=>['2027-'+String(i+1).padStart(2,'0'),s.sheetId]))
  const targets=rosterTargets(target.spreadsheetId,JSON.stringify(map))
  for(let i=1;i<=7;i++){
    const pair=['R27-00'+i,'검수 명단 '+i]
    sheets.all.push([...pair,'0100000000'+i,'','2027년 1월'])
    sheets.month.push(pair)
  }
  const original=structuredClone([sheets.all,sheets.month])
  assert.equal((await seedJanuary(db,sheets.api,target)).imported,7)
  const offer=makeOperon(settings,{tenantId,lectures:[{id:'101',name:course.name,opened:true,
    lessons:lessons.map(l=>({...l,id:String(l.id)}))}]},true)
  await db.query('UPDATE regular27.intake SET offer=$1',[JSON.stringify(offer)])
  const {ports,bills,profiles,enrolled,accessed,lookups}=externalServices()
  const app={origin,enabled:true,authed:async()=>true,publicEnabled:true,intakeEnabled:true,
    discordSheet:target.spreadsheetId,followup:true,run:fn=>fn(db)}
  const board=async()=>{
    const r=await regularAdmin(new Request(origin+'/api/admin/regular'),app)
    assert.equal(r.status,200)
    return r.json()
  }
  async function post(handler,payload,key,expected){
    const path=handler===regularAdmin?'/api/admin/regular':'/api/regular/operon'
    const response=await handler(new Request(origin+path,{method:'POST',headers:{origin,
      'Content-Type':'application/json','Idempotency-Key':key},body:JSON.stringify(payload)}),app)
    assert.equal(response.status,expected)
    return response.json()
  }
  const cards=cardFixture()
  const checkCards=async()=>followup(['cards','once',dbName],{REGULAR27_DATABASE_NAME:dbName,
    REGULAR27_SHEET_ID:target.spreadsheetId,REGULAR27_CARD_ENABLED:'true',REGULAR27_CARD_CONFIG:JSON.stringify(cards.config)},
  {withClient:app.run,api:cards.api})
  const publish=()=>syncOne(db,sheets.api,targets)
  const grant=scope=>runNextLms(db,ports,scope)
  const check=scope=>pollNextPayment(db,ports.payment,scope)
  async function web(student,classId,total,payerPhone){
    const key=randomUUID()
    const sale={student,classId,version:offer.revision,payerPhone}
    const {quote}=await post(operonStudent,{...sale,action:'quote'},key,200)
    assert.equal(quote.total,total)
    assert.equal(quote.textbookFee,39000)
    const body={...sale,action:'register',snapshot:quote.snapshot,agreed:true}
    assert.equal((await post(operonStudent,body,key,201)).duplicate,false)
    assert.equal((await post(operonStudent,body,key,200)).duplicate,true)
    const scope=await one('SELECT registration_id AS "registrationId",student_key AS "studentKey" FROM regular27.requests JOIN regular27.registrations ON registration_id=id WHERE request_key=$1',[key])
    assert.equal(await sendNextBill(db,ports.payment,scope),'sent')
    assert.equal(await sendNextBill(db,ports.payment,scope),'empty')
    const bill=bills.at(-1)
    assert.equal(bill.recipientPhone,payerPhone??student.guardianPhone)
    assert.equal(bill.amountWon,total)
    const due=()=>db.query("UPDATE regular27.bills SET next_check=now(),reserved_at='2027-02-25T00:01:00+09:00' WHERE registration_id=$1",[scope.registrationId])
    await due()
    assert.equal(await check(scope),'waiting')
    assert.equal(await grant(scope),'empty')
    assert.equal(await publish(),'empty')
    assert.equal((await board()).registrations.some(r=>r.id===scope.registrationId),false)
    bill.state='F'
    bill.paidAt='2027-02-25T00:05:00+09:00'
    await due()
    assert.equal(await check(scope),'paid')
    assert.equal(await check(scope),'empty')
    assert.equal((await post(operonStudent,{action:'status',snapshot:quote.snapshot},key,200)).status,'paid')
    return scope
  }

  const first=await web(online,'online',439000)
  assert.equal((await checkCards()).cards,'checked')
  assert.equal((await board()).registrations[0].card.status,'missing')
  // The session is busy after account creation, before any enrollment.
  assert.equal(await grant(first),'pending')
  assert.deepEqual([profiles.length,accessed.length],[1,0])
  sheets.flags.lostReply=true
  assert.equal(await publish(),'pending')
  sheets.flags.lostReply=false
  assert.equal(sheets.writes.length,1)
  await db.query("UPDATE regular27.roster_jobs SET next_try=now() WHERE registration_id=$1",[first.registrationId])
  assert.equal(await publish(),'synced')
  assert.equal(sheets.writes.length,1)
  await db.query("UPDATE regular27.lms_jobs SET next_try=now() WHERE registration_id=$1",[first.registrationId])
  assert.equal(await grant(first),'done')
  assert.equal(profiles.length,1)
  assert.deepEqual(accessed,[[101,8001,201]])
  assert.deepEqual(enrolled,[])

  const second=await web(classroom,'sat',839000,'01000004002')
  cards.setUnavailable(true)
  await assert.rejects(checkCards(),/CARD_SYNC_UNCONFIRMED/)
  assert.equal(await grant(second),'done')
  sheets.flags.readFailure=true
  assert.equal(await publish(),'pending')
  assert.equal(sheets.writes.length,1)
  sheets.flags.readFailure=false
  await db.query("UPDATE regular27.roster_jobs SET next_try=now() WHERE registration_id=$1",[second.registrationId])
  assert.equal(await publish(),'synced')

  const campus=(await board()).classes[0]
  const key=randomUUID()
  const onsiteForm={student:onsite,classId:campus.classId,evidence:{kind:'roster',reference:'검수 명단'},checkedBy:'QA'}
  const {registration}=await post(regularAdmin,onsiteForm,key,201)
  assert.equal((await post(regularAdmin,onsiteForm,key,200)).duplicate,true)
  const third={registrationId:registration.id,studentKey:registration.studentKey}
  assert.equal(await sendNextBill(db,ports.payment,third),'empty')
  assert.equal(await grant(third),'done')
  assert.equal(await publish(),'synced')
  assert.deepEqual(enrolled,[[101,8002],[101,8003]])
  assert.deepEqual(accessed,[[101,8001,201],[101,8002,201,202],[101,8003,201,202]])
  assert.ok(!lookups.includes('01000004002'))
  assert.deepEqual(profiles.map(p=>p.studentPhoneNumber),[online,classroom,onsite].map(s=>s.studentPhone))

  cards.setUnavailable(false)
  cards.submit(online,'온라인',true)
  cards.submit(classroom,'대치',false)
  cards.submit(onsite,'대치',false)
  assert.equal((await checkCards()).cards,'checked')
  const state=await board()
  assert.equal(state.registrations.length,3)
  assert.equal(state.billing.length,2)
  assert.ok(state.billing.every(b=>b.status==='paid'&&b.paidOn==='2027-02-25'))
  assert.doesNotMatch(JSON.stringify([state,sheets.all,sheets.months]),/가상 검수로|검수동 101호/)
  for(const [index,scope] of [first,second,third].entries()){
    const row=state.registrations.find(r=>r.id===scope.registrationId)
    const month=index===2?3:2
    assert.equal(row.studentKey,scope.studentKey)
    assert.equal(row.month,'2027-0'+month)
    assert.equal(row.paid,index!==2)
    assert.equal(row.rosterState,'synced')
    assert.equal(row.lms.status,'done')
    assert.equal(row.lms.studentId,String(8001+index))
    assert.equal(row.card.status,'submitted')
    assert.equal(row.card.shipping,index===0?'provided':'pickup')
    const person=sheets.all.find(r=>r[0]===scope.studentKey)
    const recorded=sheets.months[month-1].find(r=>r[0]===scope.studentKey)
    assert.equal(person[4],'2027년 '+month+'월')
    assert.deepEqual(recorded.slice(1,7),[row.studentName,index===0?'온라인':'현강',row.classLabel,
      index===0?400000:800000,index===2?'홈페이지 청구 없음':'발송 완료',index===2?'미확인':'확인'])
    assert.deepEqual(recorded.slice(7,10),Array(3).fill('관리자 화면 참조'))
    assert.equal(await grant(scope),'empty')
    assert.equal(await sendNextBill(db,ports.payment,scope),'empty')
  }
  assert.equal(await publish(),'empty')
  assert.equal((await checkCards()).cards,'checked')
  assert.equal(await check({all:true}),'empty')
  assert.deepEqual([sheets.all.slice(0,8),sheets.month],original)
  assert.deepEqual(sheets.months.map(rows=>rows.length-1),[7,2,1,0,0,0,0,0,0,0,0,0])
  assert.deepEqual([bills.length,profiles.length,accessed.length,sheets.writes.length,sheets.all.length-1],[2,3,3,3,10])

  // Repeat on native PostgreSQL in CI. A correction must not run the original
  // onboarding jobs again or touch January's imported records.
  const correction={id:third.registrationId,version:0,student:onsite,checkedBy:'QA',noticePhone:onsite.studentPhone,
    evidence:{kind:'receipt',reference:'검수 영수증',amount:799000,paidOn:'2027-02-28'},reason:'현장 수납 확인',acknowledged:true}
  const editKey=randomUUID()
  const patch=()=>regularAdmin(new Request(origin+'/api/admin/regular',{method:'PATCH',headers:{origin,
    'Content-Type':'application/json','Idempotency-Key':editKey},body:JSON.stringify(correction)}),app)
  assert.equal((await patch()).status,200)
  assert.equal((await (await patch()).json()).duplicate,true)
  assert.equal(await publish(),'synced')
  assert.equal(await publish(),'empty')
  assert.equal(sheets.months[2][1][6],'확인')
  assert.deepEqual(sheets.months[2][1].slice(12,15),[onsite.studentPhone,799000,'2027-02-28'])
  assert.equal(await grant(third),'empty')
  assert.deepEqual([bills.length,profiles.length,accessed.length,sheets.all.length-1],[2,3,3,10])
  assert.deepEqual([sheets.all.slice(0,8),sheets.month],original)

  // A late start after external payment: no fabricated receipt or lesson,
  // one new account, and the same Discord + card + welcome flow.
  const person={name:'가상편입',studentPhone:'01000002004',guardianPhone:'01000003004'}
  const add=await regularAdmin(new Request(origin+'/api/admin/regular?view=classes'),app)
  const classes=await add.json()
  assert.equal(classes.registrations,undefined)
  assert.equal(classes.classes[0].campus,'대치')
  const manualForm={student:person,noticePhone:person.guardianPhone,classId:classes.onlineClass.classId,
    checkedBy:'관리자',evidence:{kind:'external',reference:'외부 수납 확인'},manualAccess:true}
  const manualKey=randomUUID()
  const {registration:newcomer}=await post(regularAdmin,manualForm,manualKey,201)
  assert.equal((await post(regularAdmin,manualForm,manualKey,200)).duplicate,true)
  await post(regularAdmin,manualForm,randomUUID(),409)
  const fourth={registrationId:newcomer.id,studentKey:newcomer.studentKey}
  assert.equal(await sendNextBill(db,ports.payment,fourth),'empty')
  assert.equal(await grant(fourth),'manual')
  assert.equal(await grant(fourth),'empty')
  assert.deepEqual([profiles.length,enrolled.length,accessed.length,bills.length],[4,2,3,2])
  assert.deepEqual(await one('SELECT paid_amount,paid_on,external_paid FROM regular27.registrations WHERE id=$1',
    [newcomer.id]),{paid_amount:null,paid_on:null,external_paid:true})
  assert.equal(await publish(),'synced')
  const recorded=sheets.months[2].find(r=>r[0]===newcomer.studentKey)
  assert.equal(recorded[6],'확인')
  assert.deepEqual(recorded.slice(12,15),[person.guardianPhone,'',''])
  const messages=[]
  const welcome=()=>runNextWelcome(db,{async send(msg){
    messages.push(msg)
    return {accepted:true,messageId:'external-qa'}
  }},{origin,sheetId:target.spreadsheetId,notionUrl:'https://example.notion.site/guide-0123456789abcdef0123456789abcdef'},
  fourth,async()=>new Response(null,{status:204,headers:{'X-Regular-Welcome':'ready-v1'}}))
  assert.equal(await welcome(),'accepted')
  assert.equal(await welcome(),'empty')
  assert.equal(messages.length,1)
  assert.equal(messages[0].phone,person.guardianPhone)
  assert.equal(messages[0].kind,'online')
  const link=await openDiscord(db,messages[0].token)
  assert.equal(link.view.lms,'manual')
  cards.submit(person,'온라인',true)
  assert.equal((await checkCards()).cards,'checked')
  const enrolledRow=(await board()).registrations.find(row=>row.id===newcomer.id)
  assert.equal(enrolledRow.paid,true)
  assert.equal(enrolledRow.lms.status,'manual')
  assert.equal(enrolledRow.lms.manualAccess,true)
  assert.equal(enrolledRow.card.status,'submitted')
  assert.equal(enrolledRow.welcome.status,'accepted')
  assert.deepEqual([sheets.all.slice(0,8),sheets.month],original)
})

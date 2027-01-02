/* eslint-disable @typescript-eslint/no-require-imports -- Local operator fixture. No listener or provider credentials. */
'use strict'
const {randomUUID}=require('node:crypto')
const {readFileSync}=require('node:fs')
const {resolve}=require('node:path')
const {isDeepStrictEqual}=require('node:util')
const {z}=require('zod')
const {makeOperon,operonSettings,readOperon}=require('../../../.regular-build/lib/regular/operon.js')
const {operonStudent}=require('../../../.regular-build/lib/regular/operon-http.js')
const {sendNextBill,pollNextPayment}=require('../../../.regular-build/lib/regular/billing.js')

const sheet='isolated-operon-payment-qa-only'
const studentKey='R27-990028'
const origin='https://operon-qa.invalid'
const input=z.strictObject({name:z.string().trim().min(1).max(40),studentPhone:z.string().regex(/^010\d{8}$/),revision:z.uuidv4()})
const approval=z.strictObject({name:input.shape.name,studentPhone:input.shape.studentPhone,registrationId:z.uuidv4()})
function requireQA(condition){if(!condition)throw Error('PAYMENT_QA_SCOPE')}

function offerFor(catalog,pin){
  const matches=catalog.lectures.filter(l=>l.id===pin.lectureId)
  const lecture=matches[0]
  requireQA(matches.length===1 && catalog.tenantId===pin.tenantId &&
    lecture.name===pin.title && lecture.name.startsWith('[검수 전용] ') &&
    lecture.lessons.length===2 && lecture.lessons[0].id===pin.first && lecture.lessons[1].id===pin.second)
  return makeOperon(operonSettings({
    onlineTuition:1000,offlineTuition:1000,textbookFee:200,lectureId:pin.lectureId,lessonId:pin.first,
    offlineLectureIds:[pin.lectureId],classes:[{classId:'unused',campus:'검수',schedule:'신청 불가'}],
  }),catalog,true)
}

// A blank embedded database only. Never read DATABASE_URL or replace a prior receipt.
async function initialize(db,catalog,pin){
  const offer=offerFor(catalog,pin)
  requireQA(typeof db.exec==='function')
  const {rows:[state]}=await db.query(`SELECT NOT EXISTS(SELECT FROM pg_namespace
    WHERE nspname NOT IN ('pg_catalog','public','information_schema','pg_toast'))
    AND NOT EXISTS(SELECT FROM pg_class WHERE relnamespace='public'::regnamespace) AS empty`)
  requireQA(state.empty)
  await db.query('BEGIN')
  try{
    for(const file of ['001_initial','002_billing','003_lms','004_discord','005_welcome','006_recovery','007_admin_edits','008_manual_lms','009_external_paid','017_roster_writes','019_notice_holds'])
      await db.exec(readFileSync(resolve(__dirname,'../../../db/regular',file+'.sql'),'utf8'))
    await db.query("ALTER TABLE regular27.students ADD CHECK (student_key='R27-990028')")
    await db.query("CREATE UNIQUE INDEX qa_one_registration ON regular27.registrations ((true))")
    await db.query(`UPDATE regular27.intake SET offer=$1,roster_file=$2,
      roster_imported_at=now(),next_number=990028 WHERE singleton`,[JSON.stringify(offer),sheet])
    await db.query('COMMIT')
  }catch(e){await db.query('ROLLBACK');throw e}
}

async function inspect(db,catalog,pin){
  const expected=offerFor(catalog,pin)
  const {current,ready}=await readOperon(db)
  requireQA(ready && current && isDeepStrictEqual(current.offer,{...expected,revision:current.offer.revision}))
  const {rows:[r]}=await db.query(`SELECT roster_file,next_number,
    (SELECT count(*)::int FROM regular27.students) AS students,
    (SELECT count(*)::int FROM regular27.registrations) AS registrations,
    (SELECT count(*)::int FROM regular27.bills) AS bills FROM regular27.intake WHERE singleton`)
  requireQA(r.roster_file===sheet && [0,1].includes(r.registrations) && r.next_number===990028+r.registrations &&
    r.students===r.registrations && r.bills<=r.registrations)
  return {revision:current.offer.revision,submitted:r.registrations===1,bills:r.bills}
}

const busy=new WeakSet()
async function apply(db,catalog,pin,body){
  requireQA(!busy.has(db))
  busy.add(db)
  try{return await submit(db,catalog,pin,body)}finally{busy.delete(db)}
}

async function submit(db,catalog,pin,body){
  const {name,studentPhone,revision}=input.parse(body)
  const state=await inspect(db,catalog,pin)
  requireQA(!state.submitted && state.revision===revision)
  const requestKey=randomUUID()
  const post=data=>operonStudent(new Request(origin+'/api/regular/operon',{method:'POST',
    headers:{origin,'Content-Type':'application/json','Idempotency-Key':requestKey},
    body:JSON.stringify({classId:'online',student:{name,studentPhone,guardianPhone:null},
      payerPhone:studentPhone,noticePhone:studentPhone,version:revision,...data})}),
    {origin,publicEnabled:true,intakeEnabled:true,run:fn=>fn(db)})
  const quote=(await (await post({action:'quote'})).json()).quote
  requireQA(quote?.total===1200 && quote.mode==='online' && quote.tuition===1000 && quote.textbookFee===200)
  const result=await post({action:'register',snapshot:quote.snapshot,agreed:true})
  requireQA(result.status===201)
  return {ok:true}
}

// Only the local operator can supply a provider. The checkout has no send route.
// Re-read the live catalog and obtain the exact approved contact and registration
// independently. No batch scope, fallback student, timer or automatic resend.
async function payment(db,catalog,pin,command,approved,provider){
  const {name,studentPhone,registrationId}=approval.parse(approved)
  const state=await inspect(db,catalog,pin)
  requireQA(state.submitted && ['send-one','poll-one'].includes(command))
  const {rows:[r]}=await db.query(`SELECT r.section,r.web_quote FROM regular27.registrations r
    JOIN regular27.students s USING(student_key) WHERE r.id=$1 AND r.student_key=$2
    AND s.name=$3 AND s.student_phone=$4 AND s.guardian_phone IS NULL
    AND r.source='web' AND r.mode='online' AND r.tuition=1000 AND r.textbook_fee=200`,
    [registrationId,studentKey,name,studentPhone])
  requireQA(r && r.web_quote.revision===state.revision && r.web_quote.payerPhone===studentPhone &&
    isDeepStrictEqual(r.section,offerFor(catalog,pin).sections[0]))
  const scope={registrationId,studentKey}
  if(command==='poll-one')return pollNextPayment(db,provider,scope)
  return sendNextBill(db,{accountId:provider.accountId,send(job){
    requireQA(job.amountWon===1200 && job.recipientPhone===studentPhone && job.recipientName===name)
    return provider.send({...job,productName:'[검수 전용] 오페론 온라인 수강료 및 교재비'})
  }},scope)
}

module.exports={sheet,initialize,inspect,apply,payment}

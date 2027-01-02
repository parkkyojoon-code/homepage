import {describe,it,before,beforeEach,after} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {readFileSync,readdirSync} from 'node:fs'
import {PGlite} from '@electric-sql/pglite'
import {regularAdmin,regularDiscordAdmin} from '../.regular-build/lib/regular/admin-http.js'
import {adminClasses,registerWeb} from '../.regular-build/lib/regular/ledger.js'
import {quoteWeb} from '../.regular-build/lib/regular/policy.js'
import {runNextWelcome} from '../.regular-build/lib/regular/welcome.js'
import {requestBillClosure,verifyNextBillClosure} from '../.regular-build/lib/regular/bill-closure.js'
import {readReceiptStatus} from '../.regular-build/lib/regular/payment.js'

const student={name:'검수학생',studentPhone:'01000000011',guardianPhone:'01000000012'}
const evidence={kind:'external',reference:'가상 수납'}
const origin='https://example.test',sheetId='fixture'
const offer={productId:'operon-2027',year:2027,revision:randomUUID(),webPublished:true,visible:true,
  onlineTuition:400000,offlineTuition:800000,textbookFee:39000,
  sections:[{mode:'online',tenantId:'school',lectureId:'11',lessonId:'111',classId:'online',enabled:true}]}
const batch={from:'2001-01-01T00:00:00Z'}
const billId='80000000000000000009'

describe('정규반 연락처 정정과 최초 발송의 경계',()=>{
  const db=new PGlite()
  const rows=async(sql,args)=>(await db.query(sql,args)).rows
  const ports={enabled:true,origin,discordSheet:sheetId,recovery:true,authed:async()=>true,run:f=>f(db)}
  const request=async(method,input,key=randomUUID(),path='',status=200,overrides={})=>{
    const res=await (path==='/discord'?regularDiscordAdmin:regularAdmin)(new Request(origin+'/api/admin/regular'+path,{
      method,headers:{Origin:origin,'Content-Type':'application/json','Idempotency-Key':key},body:JSON.stringify(input)
    }),{...ports,...overrides})
    const json=await res.json()
    assert.equal(res.status,status,json.error)
    return json
  }
  const sent=[]
  const welcome=()=>runNextWelcome(db,{send:async job=>{
    sent.push(job.phone)
    return {accepted:true,messageId:randomUUID()}
  }},{origin,sheetId,notionUrl:'https://example.notion.site/guide-0123456789abcdef0123456789abcdef'},
  batch,async()=>new Response(null,{status:204,headers:{'X-Regular-Welcome':'ready-v1'}}))
  let direct
  before(async()=>{
    const path=new URL('../db/regular/',import.meta.url)
    for(const name of readdirSync(path).filter(f=>/^\d{3}_.*\.sql$/.test(f)).sort())
      await db.exec(readFileSync(new URL(name,path),'utf8'))
    await db.exec(readFileSync(new URL('../db/regular-ops/alert-candidates.sql',import.meta.url),'utf8'))
    await db.query('UPDATE regular27.intake SET offer=$1,roster_file=$2,roster_imported_at=now()',[JSON.stringify(offer),sheetId])
    direct={student,classId:(await adminClasses(db)).onlineClass.classId,checkedBy:'검수',noticePhone:student.studentPhone,evidence}
  })
  after(()=>db.close())
  beforeEach(async()=>{
    sent.length=0
    await db.exec('TRUNCATE regular27.students CASCADE')
  })
  const web=async(person=student)=>{
    const applicant={student:person,classId:'online'}
    const key=randomUUID()
    const {snapshot}=quoteWeb(offer,applicant)
    const result=await registerWeb(db,key,applicant,snapshot,{productId:offer.productId,version:offer.revision,agreed:true})
    return {...result,key,snapshot}
  }
  const correction=id=>({id,student,version:0,noticePhone:'01000000015',checkedBy:'검수',evidence,
    acknowledged:true,reason:'수신 번호 확인'})
  for(const guardianPhone of [null,'01000000013'])it('기존 신청 전환 시 보호자 '+(guardianPhone?'변경':'삭제')+' 재확인',async()=>{
    const {id}=await web()
    const payload={...direct,student:{...student,guardianPhone}},key=randomUUID()
    const {guardianReview,previousGuardian}=await request('POST',payload,key,'',409)
    assert.equal(previousGuardian,student.guardianPhone)
    assert.match(guardianReview,/^[0-9a-f]{64}$/)
    await request('POST',{...payload,guardianReview},randomUUID(),'',409)
    assert.equal((await rows('SELECT guardian_phone FROM regular27.students'))[0].guardian_phone,student.guardianPhone)
    assert.equal((await rows('SELECT * FROM regular27.lms_jobs')).length,0)
    const body={...payload,guardianReview}
    assert.equal((await request('POST',body,key,'',201)).registration.id,id)
    assert.equal((await request('POST',body,key)).duplicate,true)
    assert.deepEqual(await rows(`SELECT s.guardian_phone AS current,r.web_quote->'student'->>'guardianPhone' AS original
      FROM regular27.students s JOIN regular27.registrations r USING(student_key)`),
      [{current:guardianPhone,original:student.guardianPhone}])
    assert.equal((await rows('SELECT * FROM regular27.lms_jobs')).length,1)
  })
  it('구 주문의 계정 생성 결과가 불명확하면 청구 지연 대신 대조 사유를 알린다',async()=>{
    await web()
    await db.exec(`INSERT INTO regular27.lms_bill_checks(registration_id,binding,state,issue,issue_since,checked_at,next_try)
      SELECT registration_id,binding,'review','legacy',now(),now(),now() FROM regular27.lms_bill_input`)
    assert.deepEqual(await rows("SELECT problem FROM regular27.alert_candidates WHERE stage='billing'"),[{problem:'preflight_legacy'}])
  })
  it('오래된 직접 등록은 확인을 요청하고 담당자가 명시적으로 멈추면 반복 알림을 끈다',async()=>{
    await request('POST',direct,undefined,'',201)
    await db.exec("UPDATE regular27.registrations SET confirmed_at=now()-interval '25 hours'")
    const pending=()=>rows("SELECT problem FROM regular27.alert_candidates WHERE stage='lms'")
    assert.deepEqual(await pending(),[{problem:'stale'}])
    await db.exec(`INSERT INTO regular27.lms_actions(id,registration_id,binding,action,checked_by)
      SELECT gen_random_uuid(),registration_id,binding,'pause','검수' FROM regular27.lms_guard`)
    assert.deepEqual(await pending(),[])
  })
  it('번호를 확인하는 사이 청구 예약이 시작되면 전환·연락처 변경을 취소한다',async()=>{
    await web()
    const payload={...direct,student:{...student,guardianPhone:null}},key=randomUUID()
    const {guardianReview}=await request('POST',payload,key,'',409)
    await db.exec("UPDATE regular27.registrations SET state='reserved'")
    await request('POST',{...payload,guardianReview},key,'',409)
    assert.equal((await rows('SELECT guardian_phone FROM regular27.students'))[0].guardian_phone,student.guardianPhone)
  })
  it('발송 전 수동 보류 → 읽기 실패 후 정정 → 새 번호로 한 번만 발송',async()=>{
    const {registration:{id,studentKey}}=await request('POST',direct,undefined,'',201)
    const pause=(paused,code=200)=>request('PATCH',{registrationId:id,studentKey,paused,beforeIssue:true},undefined,'/discord',code)
    assert.equal((await request('GET')).registrations[0].recovery.beforeIssue,true)
    await pause(true)
    await db.exec("UPDATE regular27.roster_jobs SET attempts=5,state='review',write_started=false")
    await request('PATCH',correction(id))
    assert.equal(await welcome(),'empty')
    await pause(false)
    assert.equal(await welcome(),'accepted')
    await pause(true,409)
    assert.equal(await welcome(),'empty')
    assert.deepEqual(sent,[correction(id).noticePhone])
  })
  it('명단 쓰기 결과 불명은 정정 거절 후에도 발송 보류를 유지한다',async()=>{
    const {registration:{id}}=await request('POST',direct,undefined,'',201)
    await db.exec("UPDATE regular27.roster_jobs SET attempts=1,write_started=true")
    const result=await request('PATCH',correction(id),undefined,'',409)
    assert.match(result.error,/첫 안내 발송을 보류/)
    assert.equal((await request('GET')).registrations[0].recovery.paused,true)
    assert.equal((await rows('SELECT edit_version FROM regular27.registrations'))[0].edit_version,0)
    assert.equal(await welcome(),'empty')
    assert.deepEqual(sent,[])
  })
  it('중단된 발송만 확인 필요로 옮기고 기존 링크를 무효화한다',async()=>{
    const {registration:{id}}=await request('POST',direct,undefined,'',201)
    await db.query("INSERT INTO regular27.discord_links(registration_id,token_hash) VALUES($1,'test')",[id])
    await db.query("INSERT INTO regular27.welcome_messages(registration_id,receipt_id,state) VALUES($1,gen_random_uuid(),'sending')",[id])
    await request('PATCH',correction(id),undefined,'',409)
    await db.exec("UPDATE regular27.welcome_messages SET reserved_at=now()-interval '2 days'")
    await request('PATCH',correction(id))
    assert.deepEqual(await rows('SELECT state,reason FROM regular27.welcome_messages'),[{state:'review',reason:'interrupted'}])
    assert.equal((await rows('SELECT expires_at<=now() AS expired FROM regular27.discord_links'))[0].expired,true)
    assert.equal(await welcome(),'empty')
    assert.deepEqual(sent,[])
  })
  for(const field of ['name','studentPhone'])it('미납 파기 확인 후 '+field+' 정정하고 한 번만 재접수한다',async()=>{
    const {id,key,snapshot}=await web()
    const path='?view=closed&id='+id
    await request('GET',undefined,undefined,path,409)
    await db.exec("UPDATE regular27.registrations SET state='reserved'")
    await db.query(`INSERT INTO regular27.bills(registration_id,account,bill_id,phase,checked_at,reason)
      VALUES($1,'fixture',$2,'review',now(),'destroyed')`,[id,billId])
    assert.ok(await requestBillClosure(db,{requestKey:randomUUID(),registrationId:id,billId,checkedBy:'검수',reason:'미수납'}))
    assert.equal(await verifyNextBillClosure(db,{accountId:'fixture',
      read:async()=>({billId,state:'D',unpaidDestroyed:true,paidAt:null,amountWon:null})}),'closed')
    const fixed={...student,[field]:field==='name'?'정정학생':'01000000016'}
    const input={action:'correctClosed',id,identityChecked:true,version:0,student:fixed,checkedBy:'확인자',reason:'오타 정정'}
    await request('GET',undefined,undefined,path,401,{authed:async()=>false})
    assert.deepEqual((await request('GET',undefined,undefined,path)).student,student)
    await request('PATCH',{...input,identityChecked:false},undefined,'',400)
    await db.exec("INSERT INTO regular27.students(student_key,name,student_phone,preexisting) VALUES('R27-001','다른학생','01000000088',true)")
    await request('PATCH',{...input,student:{...fixed,guardianPhone:'01000000088'}},undefined,'',409)
    const editKey=randomUUID()
    assert.equal((await request('PATCH',input,editKey)).duplicate,false)
    assert.equal((await request('PATCH',input,editKey)).duplicate,true)
    assert.equal(await readReceiptStatus(db,key,snapshot),'closed')
    assert.equal((await rows('SELECT web_quote FROM regular27.registrations'))[0].web_quote.student[field],student[field])
    assert.equal((await rows('SELECT * FROM regular27.admin_edits')).length,1)
    assert.equal((await rows('SELECT * FROM regular27.lms_jobs')).length,0)
    await web(fixed)
    await request('GET',undefined,undefined,path,409)
    await request('PATCH',{...input,version:1,student},undefined,'',409)
    await assert.rejects(web(fixed),/ALREADY_REGISTERED/)
    assert.equal((await rows('SELECT * FROM regular27.bills')).length,1)
  })
})

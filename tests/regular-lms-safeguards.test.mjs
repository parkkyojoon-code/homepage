import {after,before,beforeEach,describe,it} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {readdirSync,readFileSync} from 'node:fs'
import {PGlite} from '@electric-sql/pglite'
import {sendNextBill,pollNextPayment} from '../.regular-build/lib/regular/billing.js'
import {registerWeb,adminClasses,confirmOnsite} from '../.regular-build/lib/regular/ledger.js'
import {makeOperon} from '../.regular-build/lib/regular/operon.js'
import {quoteWeb} from '../.regular-build/lib/regular/policy.js'
import {checkWaitingLms,runNextLms} from '../.regular-build/lib/regular/lms.js'
import {regularLmsSafeguards} from '../.regular-build/lib/regular/lms-safeguards-admin.js'

const db=new PGlite()
const sql=file=>readFileSync(new URL('../db/'+file,import.meta.url),'utf8')
const one=async(query,args)=>(await db.query(query,args)).rows[0]
const origin='https://example.org'
const scope={from:'2001-01-01T00:00:00Z'}
const tenantId='fixture'
const settings={onlineTuition:10000,offlineTuition:20000,textbookFee:500,
  lectureId:'101',lessonId:'211',offlineLectureIds:['101','102'],
  classes:[{classId:'sat',campus:'송도',schedule:'토요일'}]}
const offer=makeOperon(settings,{tenantId,lectures:[
  {id:'101',opened:true,name:'검수',lessons:[{id:'211',name:'첫 차시'}]},
  {id:'102',opened:true,name:'보강',lessons:[{id:'221',name:'보강 차시'}]},
]},true)
const student=n=>({name:'가상학생 '+n,studentPhone:'0100000000'+n,guardianPhone:'0100000100'+n})
const asRole=async(role,fn)=>{
  await db.exec('SET ROLE regular27_'+role)
  try {return await fn()} finally {await db.exec('RESET ROLE')}
}
let ports,sent,created
async function submit(n=1,classId='online'){
  const req={student:student(n),classId}
  const {snapshot}=quoteWeb(offer,req)
  return registerWeb(db,randomUUID(),req,snapshot,{productId:offer.productId,version:offer.revision,agreed:true})
}
async function direct(n=1){
  const {onlineClass}=await adminClasses(db)
  const result=await confirmOnsite(db,randomUUID(),{
    classId:onlineClass.classId,student:student(n),checkedBy:'검수',
    evidence:{kind:'external',reference:'가상 수납'},manualAccess:true,
  })
  return result.registration.id
}
const admin=(body,host=origin,authed=true)=>regularLmsSafeguards(new Request(origin+'/api/admin/regular/lms-safeguards',{
  method:body?'POST':'GET',headers:{origin:host,'Content-Type':'application/json'},
  ...(body ? {body:JSON.stringify(body)} : {}),
}),{origin,enabled:true,authed:async()=>authed,run:fn=>fn(db)})
const board=async()=> (await admin()).json()
const action=({id,binding,lastAction,action})=>({id,binding,lastAction,action,checkedBy:'담당',confirmed:true})
const preflight=()=>asRole('lms',()=>checkWaitingLms(db,ports,scope))
const dispatch=()=>asRole('billing',()=>sendNextBill(db,ports.payment,scope,true))
const enroll=()=>asRole('lms',()=>runNextLms(db,ports,scope,true))

describe('청구 전 대치온 확인과 직접 등록의 안전한 중지',()=>{
  before(async()=>{
    for (const file of readdirSync(new URL('../db/regular/',import.meta.url)).sort())
      if (/^\d{3}_.*\.sql$/.test(file)) await db.exec(sql('regular/'+file))
    assert.equal((await one('SELECT missing FROM regular27.lms_source_check')).missing,true)
    await db.exec(`CREATE SCHEMA daechion_orders;CREATE SCHEMA daechion_automation;
      CREATE TABLE daechion_orders.phone_claims(phone text PRIMARY KEY,order_id uuid,created_at timestamptz);
      CREATE TABLE daechion_automation.identity_phone_claims(phone text PRIMARY KEY,application_id uuid,created_at timestamptz);
      CREATE TABLE daechion_automation.browser_sessions (
        tenant_id text,seed_fingerprint text,state_ciphertext text,revision int,updated_at timestamptz);
      CREATE ROLE regular27_lms; CREATE ROLE regular27_billing; CREATE ROLE regular27_cards; CREATE ROLE regular27_notices;
      CALL regular27.refresh_lms_claim_sources();`)
    assert.equal((await one('SELECT missing FROM regular27.lms_source_check')).missing,false)
    for (const name of ['worker-roles','reliability-roles','safeguard-roles']) await db.exec(sql('regular-ops/'+name+'.sql'))
    await db.exec(sql('regular-ops/alert-candidates.sql'))
  })
  after(()=>db.close())
  beforeEach(async()=>{
    await db.exec('TRUNCATE regular27.students,daechion_orders.phone_claims,daechion_automation.identity_phone_claims CASCADE')
    await db.query('UPDATE regular27.intake SET offer=$1,roster_imported_at=now(),next_number=8',[JSON.stringify(offer)])
    sent=[];created=[]
    const profiles=[]
    ports={tenantId,payment:{accountId:'qa',send:async job=>{sent.push(job);return 'SENT'},
      read:async billId=>({billId,state:'F',amountWon:10500,paidAt:new Date().toISOString()})},
      api:{me:async()=>({tenantId}),lectures:async ids=>ids.map(id=>({id,opened:true,
        weeklyLectures:[{id:id===101?211:221,name:'검수'}]})),
        students:async()=>profiles,student:async()=>profiles[0],
        async createStudent(s){
          created.push(s)
          const profile={id:1,name:s.name,active:true,studentPhoneNumber:s.studentPhone,
            parentPhoneNumber:s.guardianPhone,parentPhoneNumber2:null}
          profiles.push(profile)
          return profile
        }},
    }
  })
  it('청구 전 승인과 역할 분리, 판매 중단 후에도 원 계약 보존, 재청구 차단',async()=>{
    await submit()
    await db.exec('UPDATE regular27.intake SET offer=NULL')
    assert.equal(await dispatch(),'empty')
    assert.equal(await preflight(),'ready')
    await assert.rejects(asRole('billing',()=>db.exec('SELECT * FROM regular27.lms_bill_checks')),{code:'42501'})
    await assert.rejects(asRole('lms',()=>db.exec('SELECT * FROM regular27.lms_actions')),{code:'42501'})
    assert.equal(await dispatch(),'sent')
    assert.equal(await dispatch(),'empty')
    assert.equal(sent.length,1)
    await db.exec('UPDATE regular27.bills SET next_check=now()')
    assert.equal(await asRole('billing',()=>pollNextPayment(db,ports.payment,{all:true})),'paid')
    ports.api.lectures=async()=>[]
    assert.equal(await enroll(),'review')
    assert.deepEqual(created,[])
  })
  for(const [label,issue,change,classId] of [
    ['작업자의 학원 변경','tenant',p=>p.tenantId='new'],
    ['API의 학원 변경','tenant',p=>p.api.me=async()=>({tenantId:'new'})],
    ['종강','course',p=>p.api.lectures=async()=>[{id:101,opened:false}]],
    ['첫 차시 변경','lesson',p=>p.api.lectures=async()=>[{id:101,opened:true,weeklyLectures:[{id:213,name:'다음'},{id:211,name:'첫'}]}]],
    ['현강 중 한 강의 누락','course',p=>p.api.lectures=async()=>[{id:101,opened:true,weeklyLectures:[{id:211,name:'정규'}]}],'sat'],
    ['조회 실패','catalog',p=>p.api.me=async()=>{throw Error('fixture')}],
  ]) it(label+'인 신청만 보류하고 다음 학생은 청구',async()=>{
    await submit(1,classId)
    const saved={...ports,api:{...ports.api}}
    change(ports)
    assert.equal(await preflight(),'review')
    assert.equal((await board())[0].reason,issue)
    assert.equal(await dispatch(),'empty')
    ports=saved
    await submit(2)
    assert.equal(await preflight(),'ready')
    assert.equal(await dispatch(),'sent')
    assert.deepEqual(sent.map(s=>s.recipientPhone),[student(2).guardianPhone])
  })
  it('확인 후 요청 교체, 승인 시각 만료, 점검 중 학생 수정은 모두 보류',async()=>{
    await submit()
    assert.equal(await preflight(),'ready')
    const {fingerprint}=await one('SELECT fingerprint FROM regular27.requests')
    await db.exec("UPDATE regular27.requests SET fingerprint='changed'")
    assert.equal(await dispatch(),'empty')
    assert.equal(await preflight(),'review')
    await db.query('UPDATE regular27.requests SET fingerprint=$1',[fingerprint])
    assert.equal(await preflight(),'ready')
    await db.exec("UPDATE regular27.lms_bill_checks SET checked_at=now()-interval '121 seconds',next_try=now()")
    assert.equal(await dispatch(),'empty')
    ports.api.me=async()=>{
      await db.exec('RESET ROLE')
      await db.exec("UPDATE regular27.students SET name='변경'")
      await db.exec('SET ROLE regular27_lms')
      return {tenantId}
    }
    assert.equal(await preflight(),'stale')
    assert.equal(await preflight(),'review')
    assert.equal((await board())[0].reason,'quote')
    assert.equal(await dispatch(),'empty')
  })
  it('웹 접수를 직접 등록으로 바꿀 때 기존 승인으로 청구 불가',async()=>{
    await submit()
    assert.equal(await preflight(),'ready')
    await direct()
    assert.equal(await dispatch(),'empty')
  })
  it('보호자와 학생의 구 주문 점유를 구분하고 청구 직전에도 확인',async()=>{
    await submit()
    const order=randomUUID(),app=randomUUID()
    await db.query("INSERT INTO daechion_orders.phone_claims VALUES($1,$2,now()-interval '2 days')",[student(1).guardianPhone,order])
    assert.equal(await preflight(),'review')
    const [item]=await board()
    assert.equal(item.reason,'legacy')
    assert.equal(item.holds[0].ref,order)
    assert.equal(item.holds[0].contact,'guardian')
    assert.equal(item.holds[0].overdue,true)
    assert.doesNotMatch(JSON.stringify(item),/0100000|가상학생/)
    await db.exec('TRUNCATE daechion_orders.phone_claims')
    assert.equal(await preflight(),'ready')
    await db.query('INSERT INTO daechion_automation.identity_phone_claims VALUES($1,$2,now())',[student(1).studentPhone,app])
    assert.equal(await dispatch(),'empty')
    const [again]=await board()
    assert.equal(again.holds[0].ref,app)
    assert.equal(again.holds[0].overdue,false)
    assert.equal(await preflight(),'review')
    await db.exec('TRUNCATE daechion_automation.identity_phone_claims')
    assert.equal(await preflight(),'ready')
    assert.equal(await dispatch(),'sent')
  })
  it('인증 복구 후 오래된 직접 등록은 수납 재확인과 일치하는 정보에만 재개',async()=>{
    await direct()
    await db.exec(`UPDATE regular27.registrations SET confirmed_at=confirmed_at-interval '6 months',
      month=to_char((confirmed_at-interval '6 months') AT TIME ZONE 'Asia/Seoul','YYYY-MM');
      UPDATE regular27.lms_jobs SET attempts=5,state='review',issue='auth';`)
    assert.equal(await enroll(),'empty')
    const [item]=await board()
    assert.equal(item.reason,'stale')
    const approve=action(item)
    assert.equal((await admin(approve,'https://invalid.example')).status,403)
    assert.equal((await admin(approve,origin,false)).status,401)
    assert.equal((await admin({...approve,confirmed:false})).status,400)
    assert.equal((await admin(approve)).status,200)
    assert.equal((await admin(approve)).status,409)
    await db.exec('UPDATE regular27.registrations SET edit_version=edit_version+1')
    assert.equal(await enroll(),'empty')
    assert.equal((await admin(action((await board())[0]))).status,200)
    assert.equal(await enroll(),'manual')
    assert.equal(created.length,1)
    assert.deepEqual(await board(),[])
  })
  it('작업자 조회 중 중지하면 생성 요청 차단, 불확실한 외부 쓰기는 강제 재개 금지',async()=>{
    await direct()
    const [item]=await board()
    assert.equal(item.action,'pause')
    ports.api.me=async()=>{
      await db.exec('RESET ROLE')
      assert.equal((await admin(action(item))).status,200)
      await db.exec('SET ROLE regular27_lms')
      return {tenantId}
    }
    assert.equal(await enroll(),'stale')
    assert.equal((await board())[0].reason,'paused')
    assert.equal(await enroll(),'empty')
    const resume=action((await board())[0])
    await db.exec('UPDATE regular27.lms_jobs SET creation_attempted=true')
    assert.equal((await admin(resume)).status,409)
    assert.equal((await board())[0].action,null)
    assert.deepEqual(created,[])
  })
  const profile=(n=1)=>({id:n,name:student(n).name,active:true,studentPhoneNumber:student(n).studentPhone,
    parentPhoneNumber:student(n).guardianPhone,parentPhoneNumber2:null})
  function readyForAccess() {
    ports.access={isAvailable:()=>true,refreshSession:async()=>({refreshed:true}),
      ensureFirstLessonAccess:async p=>{
        await p.beforeWrite()
        await p.recordEnrollment()
        return {studentId:p.studentId,lectureId:p.lectureId,weeklyLectureIds:[p.weeklyLectureId],verified:true,firstVideoVerified:true}
      }}
  }
  const paidWeb=async()=>{
    await submit()
    assert.equal(await preflight(),'ready')
    assert.equal(await dispatch(),'sent')
    const paidAt=new Date(Date.now()+1000).toISOString()
    ports.payment.read=async billId=>({billId,state:'F',amountWon:10500,paidAt})
    await db.exec('UPDATE regular27.bills SET next_check=now()')
    assert.equal(await asRole('billing',()=>pollNextPayment(db,ports.payment,{all:true})),'paid')
    readyForAccess()
  }
  for (const [label,change,issue] of [
    ['이름 불일치',()=>[{...profile(),name:'동명이인'}],'identity'],
    ['다른 학생과 보호자 번호 공유',()=>[profile(),profile(2)],'identity'],
    ['학생 번호 일치·보호자 조회 누락',phone=>phone===student(1).studentPhone?[profile()]:[],'identity'],
    ['학생 조회 실패',()=>{throw Error('network')},'lookup'],
  ])it(label+' 시 청구 전 보류, 정상 대조 후에만 청구',async()=>{
    await submit()
    ports.api.students=async phone=>change(phone)
    ports.api.student=async()=>profile()
    assert.equal(await preflight(),'review')
    assert.equal((await board())[0].reason,issue)
    assert.equal((await one("SELECT problem FROM regular27.alert_candidates WHERE stage='billing'")).problem,'preflight_'+issue)
    assert.equal(await dispatch(),'empty')
    assert.equal(created.length+sent.length,0)
    await db.exec('UPDATE regular27.lms_bill_checks SET next_try=now()')
    ports.api.students=async()=>[profile()]
    assert.equal(await preflight(),'ready')
    assert.equal(await dispatch(),'sent')
    assert.equal(await one("SELECT problem FROM regular27.alert_candidates WHERE stage='billing'"),undefined)
    assert.equal(created.length,0)
    assert.equal(sent.length,1)
  })
  it('24시간이 지난 웹 신청은 학생 조회를 반복하지 않고 다음 신청을 먼저 확인한다',async()=>{
    await submit(1)
    await db.exec("UPDATE regular27.registrations SET created_at=now()-interval '25 hours'")
    await submit(2)
    const lookedUp=[]
    ports.api.students=async phone=>{lookedUp.push(phone);return []}
    assert.equal(await preflight(),'ready')
    assert.equal(await preflight(),'empty')
    assert.deepEqual(lookedUp.sort(),[student(2).studentPhone,student(2).guardianPhone].sort())
    assert.equal(await dispatch(),'sent')
    assert.equal(await dispatch(),'empty')
    assert.equal(sent.length,1)
  })
  it('수납 후 드러난 대치온 이름 불일치 정정과 재검사는 같은 신청에 한 번만 적용',async()=>{
    await paidWeb()
    const correct={...profile(),name:'가상학생 정정'}
    ports.api.students=async()=>[correct]
    ports.api.student=async()=>correct
    assert.equal(await enroll(),'review')
    const [before]=await board()
    assert.equal(before.reason,'identity')
    assert.equal(before.action,'retry')
    const {editRegistration}=await import('../.regular-build/lib/regular/admin-edits.js')
    await editRegistration(db,randomUUID(),{id:before.id,version:0,student:{...student(1),name:correct.name},
      noticePhone:student(1).studentPhone,checkedBy:'검수',acknowledged:true,reason:'이름 대조 및 정정'})
    assert.equal((await admin(action(before))).status,409)
    const retry=action((await board())[0])
    assert.equal((await admin(retry)).status,200)
    assert.equal((await admin(retry)).status,409)
    assert.equal(await enroll(),'done')
    assert.equal(await enroll(),'empty')
    assert.equal(created.length,0)
    assert.equal(sent.length,1)
    assert.equal((await one('SELECT state FROM regular27.lms_grants')).state,'done')
  })
  const afterFailure=async()=>{
    await paidWeb()
    ports.access.ensureFirstLessonAccess=async()=>{throw Error('CONTENT_SESSION_BUSY')}
    for(let i=1;i<=5;i++){
      assert.equal(await enroll(),i<5?'pending':'review')
      await db.exec('UPDATE regular27.lms_jobs SET next_try=now()')
    }
    readyForAccess()
  }
  it('계정 연결 후 5회 연속 권한 변경 전 오류가 나면 동일 ID와 승인 내역을 다시 확인하고 복구',async()=>{
    await afterFailure()
    assert.equal(await enroll(),'done')
    assert.equal(created.length,1)
    assert.equal(sent.length,1)
    assert.equal(await enroll(),'empty')
  })
  it('연결된 대치온 ID가 달라졌다면 재검사해도 다른 학생에게 권한을 주지 않는다',async()=>{
    await afterFailure()
    ports.api.students=async()=>[{...profile(),id:5}]
    assert.equal(await enroll(),'review')
    const [item]=await board()
    assert.equal(item.reason,'binding')
    assert.equal((await admin(action(item))).status,200)
    assert.equal(await enroll(),'review')
    assert.equal(created.length,1)
    assert.equal((await one('SELECT state FROM regular27.lms_grants')).state,'pending')
  })
  it('5회 실패 후 결제가 취소됐으면 다음 조회에서 권한을 열지 않는다',async()=>{
    await afterFailure()
    ports.payment.read=async billId=>({billId,state:'C'})
    assert.equal(await enroll(),'review')
    assert.equal((await one('SELECT issue FROM regular27.lms_jobs')).issue,'payment')
    assert.equal((await one('SELECT state FROM regular27.lms_grants')).state,'pending')
  })
  it('직접 등록 후 계정만 연결된 상태에서 24시간 경과 시 대조 후 재개, 결과 불명은 제외',async()=>{
    const {onlineClass}=await adminClasses(db)
    await confirmOnsite(db,randomUUID(),{classId:onlineClass.classId,student:student(1),checkedBy:'검수',
      evidence:{kind:'external',reference:'검수'},manualAccess:false})
    readyForAccess()
    ports.access.ensureFirstLessonAccess=async()=>{throw Error('CONTENT_SESSION_BUSY')}
    assert.equal(await enroll(),'pending')
    await db.exec("UPDATE regular27.registrations SET confirmed_at=now()-interval '25 hours';UPDATE regular27.lms_jobs SET next_try=now()")
    readyForAccess()
    assert.equal(await enroll(),'empty')
    const [item]=await board()
    assert.equal(item.reason,'stale')
    assert.equal(item.action,'retry')
    assert.equal((await one("SELECT problem FROM regular27.alert_candidates WHERE stage='lms'")).problem,'stale')
    await db.exec("UPDATE regular27.lms_grants SET state='writing',lesson_ids='[211]'")
    assert.equal((await admin(action(item))).status,409)
    assert.equal((await board())[0].action,null)
    await db.exec("UPDATE regular27.lms_grants SET state='pending',lesson_ids=NULL")
    assert.equal((await admin(action((await board())[0]))).status,200)
    assert.equal(await enroll(),'done')
    assert.equal(created.length,1)
    assert.equal(sent.length,0)
  })
})

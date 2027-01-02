import assert from 'node:assert/strict'
import { after, before, beforeEach, describe, it } from 'node:test'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'
import { makeOperon } from '../.regular-build/lib/regular/operon.js'
import { quoteWeb } from '../.regular-build/lib/regular/policy.js'
import { adminBoard, adminClasses, confirmOnsite, registerWeb } from '../.regular-build/lib/regular/ledger.js'
import { sendNextBill, pollNextPayment } from '../.regular-build/lib/regular/billing.js'
import { runNextLms } from '../.regular-build/lib/regular/lms.js'
import { regularStudentTag } from '../.regular-build/lib/regular/lms-store.js'
import browser from '../workers/daechion/browser/provider.cjs'

const db=new PGlite()
const student={name:'검수 학생',studentPhone:'01000001234'}
const profile={id:71,name:student.name,studentPhoneNumber:student.studentPhone,active:true}
const catalog={tenantId:'test',lectures:[{id:'11',name:'대치',opened:true,lessons:[{id:'21',name:'첫 달'}]}]}
const settings={onlineTuition:400000,offlineTuition:800000,textbookFee:39000,lectureId:'11',lessonId:'21',
  offlineLectureIds:['11'],classes:['일산','대치','송도','부산','부산점'].map((campus,i)=>({
    classId:'sat-'+i,campus,schedule:'대치·온라인 공통'}))}
const offer=makeOperon(settings,catalog,true)
const batch={from:'2001-01-01T00:00:00Z'}
const status=async()=>(await db.query('SELECT state,tag_state FROM regular27.lms_jobs')).rows[0]
let profiles,ports,tags,created

it('프로세스2에서는 태그 기능을 노출하지 않고 잘못된 태그·계정은 브라우저 실행 전에 차단한다',async()=>{
  const env={DAECHION_CONTENT_BROWSER_ENABLED:'true',DAECHION_CONTENT_BROWSER_VERIFIED:'true',
    DAECHION_TENANT_ID:'test',DAECHION_BROWSER_STORAGE_STATE:JSON.stringify({
      cookies:[{domain:'parkkyojoon.daechion.com'}],origins:[]})}
  let launches=0
  const make=()=>browser.browserAccessProvider(env,{me:async()=>({tenantId:'test'}),student:async()=>profile},
    {launch:async()=>{launches++;throw Error('unexpected launch')}})
  assert.equal(make().ensureRegularTag,undefined)
  env.REGULAR27_LMS_TAGS_ENABLED='true'
  const input={studentId:71,studentName:student.name,studentPhone:student.studentPhone,tag:'수리논술 대치',beforeWrite:async()=>{}}
  for(const change of [{tag:'수리논술 대치2'},{studentId:72},{studentPhone:'01000004567'},{beforeWrite:undefined}]){
    await assert.rejects(make().ensureRegularTag({...input,...change}),/CONTENT_ACCESS_UNCONFIRMED/)
  }
  assert.equal(launches,0)
})

async function onsite(index,manualAccess=false) {
  const {classes}=await adminClasses(db)
  await confirmOnsite(db,randomUUID(),{student,classId:classes[index].classId,manualAccess,
    checkedBy:'검수',evidence:{kind:'external',reference:'수납 확인'}})
}
const run=()=>runNextLms(db,ports,batch)

describe('정규반 신규 계정 태그',()=>{
  before(async()=>{
    for(const name of ['001_initial','002_billing','003_lms','004_discord','005_welcome','006_recovery',
      '007_admin_edits','008_manual_lms','009_external_paid','010_products','011_operational_alerts'])
      await db.exec(readFileSync(new URL('../db/regular/'+name+'.sql',import.meta.url),'utf8'))
  })
  after(()=>db.close())
  beforeEach(async()=>{
    await db.exec('TRUNCATE regular27.students CASCADE')
    await db.query('UPDATE regular27.intake SET offer=$1,roster_imported_at=now(),next_number=8',[JSON.stringify(offer)])
    profiles=[]; tags=[]; created=0
    ports={tenantId:catalog.tenantId,tagsEnabled:true,
      api:{
        me:async()=>({tenantId:catalog.tenantId}),students:async()=>profiles,student:async()=>profiles[0],
        async createStudent(){created++;profiles.push(profile);return profile},
        lectures:async()=>[{id:11,opened:true,weeklyLectures:[{id:21,name:'첫 달'}]}],
        enroll:async(lectureId,studentId)=>({lectureId,studentId,enrolledWeeklyLectureIds:[21],alreadyEnrolledWeeklyLectureIds:[]})
      },
      access:{
        isAvailable:()=>true,refreshSession:async()=>({refreshed:true}),
        async ensureRegularTag(job){
          await job.beforeWrite()
          tags.push([job.studentId,job.tag])
          return {studentId:job.studentId,tag:job.tag,verified:true}
        },
        async ensureContentAccess(job){
          await job.beforeWrite()
          return {verified:true,lectureId:job.lectureId,studentId:job.studentId,weeklyLectureIds:[21]}
        },
        async ensureFirstLessonAccess(job){
          await job.beforeWrite()
          await job.recordEnrollment()
          return {verified:true,lectureId:job.lectureId,studentId:job.studentId,weeklyLectureIds:[21]}
        },
      }}
  })
  it('웹 결제 확인을 거친 새 계정은 온라인 태그를 한 번만 받는다',async()=>{
    const form={student,classId:'online'}, {snapshot}=quoteWeb(offer,form)
    await registerWeb(db,randomUUID(),form,snapshot,{productId:offer.productId,version:offer.revision,agreed:true})
    assert.equal(await run(),'empty')
    let paidAt
    ports.payment={accountId:'test',send:async()=>'SENT',read:async billId=>({state:'F',billId,amountWon:439000,paidAt})}
    assert.equal(await sendNextBill(db,ports.payment,batch),'sent')
    paidAt=new Date().toISOString()
    await db.query('UPDATE regular27.bills SET next_check=now()')
    assert.equal(await pollNextPayment(db,ports.payment,{all:true}),'paid')
    assert.equal(await run(),'done')
    assert.equal(await run(),'empty')
    assert.deepEqual(tags,[[71,'수리논술 온라인']])
    assert.deepEqual(await status(),{state:'done',tag_state:'done'})
    const [row]=(await adminBoard(db)).registrations
    assert.equal(row.lms.tagState,'done')
    assert.equal(row.lms.tagName,'수리논술 온라인')
    assert.equal('tag_section' in row,false)
  })
  for(const [i,campus] of ['일산','대치','송도','부산'].entries())
    it(campus+' 현강은 반·수업명과 무관하게 캠퍼스 태그를 받는다',async()=>{
      await onsite(i,i===0)
      assert.equal(await run(),i===0?'manual':'done')
      assert.deepEqual(tags,[[71,'수리논술 '+campus]])
      assert.equal((await status()).tag_state,'done')
    })
  it('다른 상품명에 캠퍼스가 있어도 정해진 코드에만 연결한다',async()=>{
    const product={productId:'p1-'+randomUUID(),productName:'부산 신설'}
    const online=offer.sections.find(s=>s.mode==='online')
    assert.equal(regularStudentTag({...online,...product}),'수리논술 온라인')
    assert.equal(regularStudentTag({...online,enabled:false}),null)
    await onsite(4)
    assert.equal(await run(),'done')
    assert.deepEqual(tags,[])
    assert.equal((await status()).tag_state,'review')
  })
  it('기존 계정의 태그는 변경하지 않는다',async()=>{
    await onsite(2)
    profiles.push(profile)
    assert.equal(await run(),'done')
    assert.deepEqual([created,tags],[0,[]])
    assert.equal((await status()).tag_state,null)
    assert.equal((await adminBoard(db)).registrations[0].lms.tagState,undefined)
  })
  it('생성 요청 결과가 유실되면 재생성이나 태그 변경 없이 확인 대상으로 둔다',async()=>{
    await onsite(2)
    const create=ports.api.createStudent
    ports.api.createStudent=async()=>{await create();throw Error('ambiguous')}
    assert.equal(await run(),'pending')
    await db.query('UPDATE regular27.lms_jobs SET next_try=now()')
    assert.equal(await run(),'done')
    assert.deepEqual([created,tags],[1,[]])
    assert.equal((await status()).tag_state,'review')
  })
  for(const result of ['failed','wrong','timeout'])it('태그 확인 실패 시 수강 권한은 처리한다 · '+result,async()=>{
    await onsite(1)
    ports.access.ensureRegularTag=async job=>{
      await job.beforeWrite()
      if(result==='failed')throw Error('unavailable')
      return {verified:result!=='timeout',studentId:71,tag:result==='wrong'?'수리논술 부산':job.tag}
    }
    assert.equal(await run(),'done')
    assert.deepEqual(await status(),{state:'done',tag_state:'review'})
  })
  it('태그 저장 직전 학생이 바뀌면 잘못된 계정으로 등록하지 않는다',async()=>{
    await onsite(1)
    ports.access.ensureRegularTag=async job=>{
      profiles[0]={...profile,id:72}
      await job.beforeWrite()
      tags.push('invalid')
    }
    assert.equal(await run(),'review')
    assert.deepEqual(tags,[])
    assert.equal((await status()).tag_state,'review')
  })
  it('중단된 태그 작업은 다시 토글하지 않고 관리자에게 알린다',async()=>{
    await onsite(2)
    profiles.push(profile)
    await db.query("UPDATE regular27.lms_jobs SET student_id=71,creation_attempted=true,linked_at=now(),tag_state='running',tag_updated_at=now()-interval '11 minutes'")
    assert.equal((await adminBoard(db)).registrations[0].lms.tagState,'review')
    assert.equal(await run(),'done')
    assert.deepEqual(tags,[])
    assert.equal((await status()).tag_state,'review')
  })
})

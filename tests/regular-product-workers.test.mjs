import assert from 'node:assert/strict'
import {after, before, beforeEach, describe, it} from 'node:test'
import {randomUUID} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {PGlite} from '@electric-sql/pglite'
import {makeOperon,readOperon,saveOperon,hideOperon} from '../.regular-build/lib/regular/operon.js'
import {quoteWeb} from '../.regular-build/lib/regular/policy.js'
import {adminClasses,confirmOnsite,registerWeb} from '../.regular-build/lib/regular/ledger.js'
import {sendNextBill,pollNextPayment} from '../.regular-build/lib/regular/billing.js'
import {billingBoard,readReceiptStatus} from '../.regular-build/lib/regular/payment.js'
import {runNextLms} from '../.regular-build/lib/regular/lms.js'
import {runNextWelcome} from '../.regular-build/lib/regular/welcome.js'
import {requestDiscordReissue,runNextReissue} from '../.regular-build/lib/regular/discord-reissue.js'

const student={name:'검수학생',studentPhone:'01000001234'}
const productId='p1-'+randomUUID()
const catalog={tenantId:'test-school',lectures:['11','21'].map(id=>({
  id,name:'동명 강의',opened:true,lessons:[{id:id+'1',name:'1~4주'},{id:id+'2',name:'5~8주'}],
}))}
const settings={
  details:{name:'추가 정규반',description:'',duration:'',keywords:[],image:'/images/suri.jpg'},
  onlineTuition:150000,offlineTuition:200000,textbookFee:10000,lectureId:'21',lessonId:'211',
  offlineLectureIds:['21'],classes:[{classId:'sat',campus:'대치',schedule:'토요일'}],
}
const notice={origin:'https://test.example.org',sheetId:'test-roster',
  notionUrl:'https://example.notion.site/guide-0123456789abcdef0123456789abcdef'}
const batch={from:'2001-01-01T00:00:00Z'}

describe('정규반 상품별 결제와 자동화',()=>{
  let offer
  const db=new PGlite()
  before(async()=>{
    for(const migration of ['001_initial','002_billing','003_lms','004_discord','005_welcome','006_recovery',
      '007_admin_edits','008_manual_lms','009_external_paid','010_products'])
      await db.exec(readFileSync(new URL('../db/regular/'+migration+'.sql',import.meta.url),'utf8'))
  })
  after(()=>db.close())
  beforeEach(async()=>{
    await db.exec('TRUNCATE regular27.students,regular27.products CASCADE')
    const original=makeOperon({...settings,details:undefined,lectureId:'11',lessonId:'111',
      onlineTuition:400000,offlineLectureIds:['11']},catalog,true)
    await db.query('UPDATE regular27.intake SET offer=$1,roster_file=$2,roster_imported_at=now(),next_number=8',
      [JSON.stringify(original),notice.sheetId])
    const draft=makeOperon(settings,catalog,false,productId)
    await saveOperon(db,null,draft,false)
    offer=makeOperon(settings,catalog,true,productId)
    await saveOperon(db,draft.revision,offer,true)
  })

  async function apply() {
    const key=randomUUID()
    const applicant={student,classId:'online'}
    const {snapshot}=quoteWeb(offer,applicant)
    await registerWeb(db,key,applicant,snapshot,{productId,version:offer.revision,agreed:true})
    return {key,snapshot}
  }

  function provider(){
    const messages=[],access=[],bills=[]
    const payment={
      accountId:'test-merchant',
      async send(job){bills.push(job);return 'SENT'},
      async read(billId){return {billId,state:'F',amountWon:160000,paidAt:approval}},
    }
    let approval
    const poll=async()=>{
      approval=new Date().toISOString()
      await db.query('UPDATE regular27.bills SET next_check=now()')
      return pollNextPayment(db,payment,{all:true})
    }
    const profile={id:12,name:student.name,studentPhoneNumber:student.studentPhone,active:true}
    const lms={tenantId:catalog.tenantId,payment,api:{
      me:async()=>({tenantId:catalog.tenantId}),students:async()=>[profile],student:async()=>profile,
      lectures:async()=>catalog.lectures.map(l=>({id:Number(l.id),opened:true,
        weeklyLectures:l.lessons.map(w=>({name:w.name,id:Number(w.id)}))})),
    },access:{isAvailable:()=>true,refreshSession:async()=>({refreshed:true}),
      async ensureFirstLessonAccess(job){
        await job.beforeWrite()
        await job.recordEnrollment()
        const result={verified:true,lectureId:job.lectureId,studentId:job.studentId,weeklyLectureIds:[job.weeklyLectureId]}
        access.push(result)
        return result
      }}}
    const sender={async send(data){messages.push(data);return {accepted:true,messageId:randomUUID()}}}
    const ready=async()=>new Response(null,{status:204,headers:{'X-Regular-Welcome':'ready-v1'}})
    return {bills,messages,access,poll,payment,lms,sender,ready}
  }

  it('접수 뒤 상품을 숨기고 가격·강의·이름을 바꿔도 첫 청구, 권한, 첫 안내와 재발급은 원 신청을 따른다',async()=>{
    const {key,snapshot}=await apply()
    await hideOperon(db,offer.revision,false,productId)
    const hidden=await readOperon(db,productId)
    const changed=makeOperon({...settings,details:{...settings.details,name:'바뀐 이름'},onlineTuition:500000,
      lectureId:'11',lessonId:'111'},catalog,false,productId)
    await saveOperon(db,hidden.current.offer.revision,changed,false)

    const p=provider()
    assert.equal(await sendNextBill(db,p.payment,batch),'sent')
    assert.equal(await sendNextBill(db,p.payment,batch),'empty')
    assert.equal(p.bills.length,1)
    assert.equal(p.bills[0].productName,'추가 정규반 온라인 첫 달 수강료 및 교재비')
    assert.equal(p.bills[0].amountWon,160000)
    assert.equal((await billingBoard(db))[0].classLabel,'추가 정규반 · 온라인')
    assert.equal(await p.poll(),'paid')
    assert.equal(await readReceiptStatus(db,key,snapshot),null)
    assert.equal(await readReceiptStatus(db,key,snapshot,'p1-'+randomUUID()),null)
    assert.equal(await readReceiptStatus(db,key,snapshot,productId),'paid')
    assert.equal(await runNextLms(db,p.lms,batch),'done')
    assert.deepEqual(p.access,[{verified:true,lectureId:21,studentId:12,weeklyLectureIds:[211]}])
    assert.equal(await runNextWelcome(db,p.sender,notice,batch,p.ready),'accepted')
    await requestDiscordReissue(db,notice,student)
    assert.equal(await runNextReissue(db,p.sender,notice),'accepted')
    assert.deepEqual(p.messages.map(m=>[m.kind,m.courseName,m.classLabel]),
      [['online','추가 정규반','온라인'],['reissue','추가 정규반',undefined]])
  })

  it('관리자 수납 등록에서 계정만 연결해도 추가 상품명이 유지되며 청구나 차시 부여가 없다',async()=>{
    const {extraOnline}=await adminClasses(db)
    await confirmOnsite(db,randomUUID(),{student,classId:extraOnline[0].classId,manualAccess:true,
      checkedBy:'검수',evidence:{kind:'external',reference:'수납 확인'}})
    const p=provider()
    assert.equal(await sendNextBill(db,p.payment,batch),'empty')
    assert.equal(await runNextLms(db,p.lms,batch),'manual')
    assert.deepEqual(p.access,[])
    assert.equal(await runNextWelcome(db,p.sender,notice,batch,p.ready),'accepted')
    assert.equal(p.messages[0].courseName,'추가 정규반')
  })

  for(const issued of [false,true])it('신청과 다른 상품으로 바뀐 차시를 보류한다 · '+(issued?'청구 후':'청구 전'),async()=>{
    await apply()
    const p=provider()
    if(issued)assert.equal(await sendNextBill(db,p.payment,batch),'sent')
    await db.query("UPDATE regular27.registrations SET section=jsonb_set(section,'{productId}',to_jsonb($1::text))",
      ['p1-'+randomUUID()])
    assert.equal(issued?await p.poll():await sendNextBill(db,p.payment,batch),'review')
    assert.equal(p.bills.length,Number(issued))
    assert.equal((await billingBoard(db))[0].billId,p.bills[0]?.billId??null)
    assert.equal(await runNextLms(db,p.lms,batch),'empty')
    assert.equal(await runNextWelcome(db,p.sender,notice,batch,p.ready),'empty')
  })
})

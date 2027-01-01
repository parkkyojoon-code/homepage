import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'
import { sendNextBill, pollNextPayment } from '../.regular-build/lib/regular/billing.js'
import { adminBoard, confirmOnsite, previewWeb, registerWeb } from '../.regular-build/lib/regular/ledger.js'
import { discordStudent } from '../.regular-build/lib/regular/discord-http.js'
import { requestDiscordReissue, runNextReissue } from '../.regular-build/lib/regular/discord-reissue.js'
import { runNextWelcome } from '../.regular-build/lib/regular/welcome.js'
import { withFollowupBoard } from '../.regular-build/lib/regular/followup.js'
import { syncCards } from '../.regular-build/lib/regular/cards.js'
import { run } from '../scripts/regular-followup.cjs'
import { openDiscord } from '../.regular-build/lib/regular/discord-store.js'

const student = { name:'검수 학생', studentPhone:'01000001111', guardianPhone:'01000002222' }
const identity = { name:student.name, studentPhone:student.studentPhone }
const payerPhone = '01000003333'
const direct = '01000004444'
const offer = { year:2027, revision:randomUUID(), productId:'operon-2027', visible:true, webPublished:true,
  onlineTuition:10000, offlineTuition:20000, textbookFee:1000, sections:[
    {mode:'online',classId:'online',enabled:true,tenantId:'fixture',lectureId:'10',lessonId:'20'},
    {mode:'offline',classId:'sat',enabled:true,tenantId:'fixture',campus:'검수관',schedule:'토요일',lectureIds:['10']},
  ] }
const settings = { origin:'https://regular.example.test', sheetId:'fixture-roster',
  notionUrl:'https://example.notion.site/guide-0123456789abcdef0123456789abcdef' }
const batch = { from:'2001-01-01T00:00:00Z' }

describe('오페론 신청별 알림톡 수신 번호', () => {
  const db = new PGlite()
  const sent = []
  const provider = { async send(message) {
    sent.push(message.phone)
    return { accepted:true, messageId:randomUUID() }
  }}
  const preflight = (url,init) => discordStudent(new Request(url,init),{
    ...settings, enabled:true, followup:true, clientId:'100000000000000001', clientSecret:'fixture',
    cardUrl:'https://forms.gle/Testing12345', run:fn=>fn(db),
  })
  const welcome = () => runNextWelcome(db,provider,settings,batch,preflight)
  const reissue = () => runNextReissue(db,provider,settings)
  const newRecipient = value => db.query(`UPDATE regular27.registrations
    SET web_quote=jsonb_set(web_quote,'{noticePhone}',to_jsonb($1::text))`,[value])

  before(async () => {
    for (const file of ['001_initial','002_billing','003_lms','004_discord','005_welcome','006_recovery','007_admin_edits','008_manual_lms','009_external_paid'])
      await db.exec(readFileSync(new URL('../db/regular/'+file+'.sql',import.meta.url),'utf8'))
  })
  after(() => db.close())
  beforeEach(async () => {
    sent.length=0
    await db.exec('TRUNCATE regular27.students CASCADE')
    await db.query('UPDATE regular27.intake SET roster_imported_at=now(),roster_file=$1,next_number=8,offer=$2',
      [settings.sheetId,JSON.stringify(offer)])
  })

  async function register(noticePhone,classId='online') {
    const input = { student,classId,payerPhone,...(noticePhone && {noticePhone}) }
    const {snapshot} = await previewWeb(db,input)
    await registerWeb(db,randomUUID(),input,snapshot,{productId:offer.productId,version:offer.revision,agreed:true})
  }
  async function pay() {
    const bills = []
    const payment = {
      accountId:'fixture',
      async send(job) { bills.push(job); return 'SENT' },
      async read(billId) { return {billId,state:'F',amountWon:bills[0].amountWon,paidAt:new Date().toISOString()} },
    }
    assert.equal(await sendNextBill(db,payment,batch),'sent')
    assert.deepEqual(bills.map(b=>b.recipientPhone),[payerPhone])
    assert.equal(await welcome(),'empty')
    await db.query('UPDATE regular27.bills SET next_check=now()')
    assert.equal(await pollNextPayment(db,payment,{all:true}),'paid')
  }

  for (const [label,phone,section] of [
    ['기존 신청',undefined,'online'], ['학생',student.studentPhone,'sat'],
    ['보호자',student.guardianPhone,'online'], ['직접 입력',direct,'sat'],
  ]) {
    it(label+' 선택에 따라 초기 안내와 재발급을 보내고, 청구·본인 확인·학생카드 정보는 유지한다', async () => {
      await register(phone,section)
      await pay()
      const {rows:[row]}=await db.query('SELECT web_quote FROM regular27.registrations')
      assert.equal(row.web_quote.noticePhone,phone)
      assert.deepEqual(row.web_quote.student,student)
      assert.equal(await welcome(),'accepted')
      for (const other of [student.guardianPhone,payerPhone,direct])
        await requestDiscordReissue(db,settings,{...identity,studentPhone:other})
      assert.equal(await reissue(),'empty')
      await requestDiscordReissue(db,settings,identity)
      assert.equal(await reissue(),'accepted')
      assert.deepEqual(sent,[phone??student.studentPhone,phone??student.studentPhone])
      let card
      await syncCards(db,settings.sheetId,async ([entry])=>{
        card=entry
        return new Map([[entry.studentKey,{status:'missing',shipping:entry.mode==='online'?'pending':'pickup'}]])
      })
      assert.equal(card.studentPhone,student.studentPhone)
      assert.equal(card.guardianPhone,student.guardianPhone)
      assert.ok(!('noticePhone' in card))
      const board=await withFollowupBoard(db,(await adminBoard(db)).registrations)
      assert.equal(board[0].welcome.recipientLast4,(phone??student.studentPhone).slice(-4))
      assert.ok(!JSON.stringify(board).includes(direct))
    })
  }

  it('작업자가 보호자에게 온라인 등록과 재발급 알림톡을 보내고 버튼으로 같은 학생의 연결 화면을 연다',async t=>{
    await register(student.guardianPhone)
    await pay()
    const {rows:[row]}=await db.query('SELECT id,student_key,current_database() AS db FROM regular27.registrations')
    const env={
      REGULAR27_ORIGIN:'https://pkjmath.com',REGULAR27_DATABASE_NAME:row.db,REGULAR27_SHEET_ID:settings.sheetId,
      REGULAR27_WELCOME_ENABLED:'true',REGULAR27_DISCORD_REISSUE_ENABLED:'true',
      REGULAR27_WELCOME_NOTION_URL:settings.notionUrl,REGULAR27_WELCOME_GUIDE_REVIEWED:'true',
      SOLAPI_API_KEY:'fixture',SOLAPI_API_SECRET:'fixture',REGULAR27_ALIMTALK_PF_ID:'fixture-profile',
      REGULAR27_ALIMTALK_ONLINE_TEMPLATE_ID:'online',REGULAR27_ALIMTALK_OFFLINE_TEMPLATE_ID:'offline',
      REGULAR27_ALIMTALK_REISSUE_TEMPLATE_ID:'reissue',
    }
    const deps={withClient:fn=>fn(db),fetch:(url,init)=>discordStudent(new Request(url,init),{
      ...settings,origin:env.REGULAR27_ORIGIN,enabled:true,followup:true,recovery:true,reissue:true,
      clientId:'100000000000000001',clientSecret:'fixture',cardUrl:'https://forms.gle/Testing12345',run:fn=>fn(db),
    })}
    const deliveries=[]
    t.mock.method(globalThis,'fetch',async (url,init)=>{
      assert.equal(url,'https://api.solapi.com/messages/v4/send-many/detail')
      const {messages:[message]}=JSON.parse(init.body)
      deliveries.push(message)
      return Response.json({groupInfo:{count:{registeredSuccess:1,registeredFailed:0}},
        messageList:[{statusCode:'2000',messageId:randomUUID(),customFields:message.customFields}]})
    })
    const first=['welcome','one',row.db,row.student_key,row.id]
    assert.deepEqual(await run(first,env,deps),{welcome:'accepted'})
    assert.deepEqual(await run(first,env,deps),{welcome:'empty'})
    await requestDiscordReissue(db,settings,identity)
    assert.deepEqual(await run(['reissue','once',row.db],env,deps),{reissue:'accepted'})
    assert.deepEqual(await run(['reissue','once',row.db],env,deps),{reissue:'empty'})
    assert.deepEqual(deliveries.map(m=>m.kakaoOptions.templateId),['online','reissue'])
    const tokens=[]
    for (const message of deliveries) {
      assert.equal(message.type,'ATA')
      assert.equal(message.to,student.guardianPhone)
      assert.equal(message.kakaoOptions.disableSms,true)
      assert.ok(!('from' in message||'text' in message))
      for (const personal of [student.name,payerPhone,student.studentPhone])
        assert.ok(!JSON.stringify(message).includes(personal))
      const vars=message.kakaoOptions.variables
      assert.equal(Object.keys(vars).length,tokens.length===0?7:3)
      const link=new URL('https://'+vars['#{연결주소}'])
      assert.equal(link.origin+link.pathname+link.search,env.REGULAR27_ORIGIN+'/regular/discord')
      assert.match(link.hash,/^#link=[\w-]{43}$/)
      const token=link.hash.slice(6)
      assert.equal((await openDiscord(db,token)).view.classLabel,'온라인')
      tokens.push(token)
    }
    assert.notEqual(tokens[0],tokens[1])
    await assert.rejects(openDiscord(db,tokens[0]))
  })

  it('홈페이지 신청을 현장 명단으로 확정하면 보관된 웹 신청서를 발송에 사용하지 않는다',async () => {
    await register(direct,'sat')
    const {classes}=await adminBoard(db)
    await confirmOnsite(db,randomUUID(),{ student,classId:classes[0].classId,checkedBy:'검수 담당자',
      evidence:{kind:'roster',reference:'검수 명단'} })
    assert.equal(await welcome(),'accepted')
    await requestDiscordReissue(db,settings,identity)
    assert.equal(await reissue(),'accepted')
    assert.deepEqual(sent,[student.studentPhone,student.studentPhone])
  })

  it('신청 확인 당시의 수신 번호가 바뀌면 결제선생이 청구하기 전에 보류한다',async () => {
    await register(direct)
    await newRecipient(student.guardianPhone)
    assert.equal(await sendNextBill(db,{accountId:'fixture',send:async()=>{sent.push('bill');return 'SENT'}},batch),'review')
    assert.deepEqual(sent,[])
  })

  it('재발급을 예약한 뒤 수신 번호가 바뀌면 다른 번호로 보내지 않는다',async () => {
    await register(direct)
    await pay()
    assert.equal(await welcome(),'accepted')
    await requestDiscordReissue(db,settings,identity)
    await newRecipient(student.guardianPhone)
    assert.equal(await reissue(),'cancelled')
    assert.deepEqual(sent,[direct])
  })

  it('학생에게만 문자를 보내던 이전 작업자는 새 웹에서 발송 전 확인을 통과하지 못한다',async () => {
    await register(direct)
    await pay()
    const oldGuide = createHash('sha256').update(JSON.stringify(['regular27-welcome-v2-alimtalk',
      settings.origin,settings.sheetId,settings.notionUrl])).digest('base64url')
    await assert.rejects(runNextWelcome(db,provider,settings,batch,(url,init)=>
      preflight(url,{...init,body:JSON.stringify({...JSON.parse(init.body),guide:oldGuide})})),/WELCOME_WEB_NOT_READY/)
    assert.deepEqual(sent,[])
    assert.equal(await welcome(),'accepted')
    assert.deepEqual(sent,[direct])
  })
})

import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'
import { adminBoard, confirmOnsite, previewWeb, registerWeb, readReceiptStatus } from '../.regular-build/lib/regular/ledger.js'
import { runNextWelcome } from '../.regular-build/lib/regular/welcome.js'
import { discordStudent } from '../.regular-build/lib/regular/discord-http.js'
import { solapiAlimtalkProvider } from '../.regular-build/lib/regular/alimtalk.js'
import { syncCards } from '../.regular-build/lib/regular/cards.js'
import { studentFollowup } from '../.regular-build/lib/regular/followup.js'
import { regularAdmin } from '../.regular-build/lib/regular/admin-http.js'
import { makeOperon } from '../.regular-build/lib/regular/operon.js'
import { sendNextBill, pollNextPayment } from '../.regular-build/lib/regular/billing.js'
import { issueDiscord, openDiscord, readDiscord } from '../.regular-build/lib/regular/discord-store.js'

const offer = makeOperon({
  onlineTuition: 10000, offlineTuition: 20000, textbookFee: 1000, lectureId: '10', lessonId: '20',
  offlineLectureIds: ['10'], classes: [{ classId: 'sat', campus: '검수관', schedule: '토요일 오전' }],
}, { tenantId: 'fixture', lectures: [{ id: '10', name: '검수', opened: true, lessons: [{ id: '20', name: '1~4주' }] }] }, true)
const student = { name: '가상 학생', studentPhone: '01000001111', guardianPhone: '01000002222' }
const payerPhone = '01000003333'
const origin = 'https://regular.example.test'
const sheet = 'fixture-roster'
const settings = { origin, sheetId: sheet, notionUrl: 'https://example.notion.site/guide-0123456789abcdef0123456789abcdef' }
const batch = { from: '2001-01-01T00:00:00Z' }

describe('오페론 최초 안내와 학생카드', () => {
  const db = new PGlite()
  const admin = { enabled: true, origin, discordSheet: sheet, followup: true, authed: async () => true, run: fn => fn(db) }
  const messages = []
  const accepted = { accepted: true, messageId: 'fixture-accepted' }
  const webPorts = { ...settings, enabled:true, followup:true, clientId:'100000000000000001',clientSecret:'fixture',
    cardUrl:'https://forms.gle/Testing12345',run:fn=>fn(db),fetch:async()=>{throw Error('unexpected OAuth')} }
  const webCheck = (url,init) => discordStudent(new Request(url,init),webPorts)
  function run(scope = batch, reply = async () => accepted, config = settings, check = webCheck) {
    return runNextWelcome(db, {
      async send(message) {
        messages.push(message)
        return reply(message)
      },
    }, config, scope, check)
  }
  before(async () => {
    for (const file of ['001_initial.sql', '002_billing.sql', '003_lms.sql', '004_discord.sql', '005_welcome.sql', '006_recovery.sql', '007_admin_edits.sql','008_manual_lms.sql','009_external_paid.sql'])
      await db.exec(readFileSync(new URL('../db/regular/' + file, import.meta.url), 'utf8'))
  })
  after(() => db.close())
  beforeEach(async () => {
    messages.length = 0
    await db.exec('TRUNCATE regular27.students CASCADE')
    await db.query('UPDATE regular27.card_sync SET failed=false')
    await db.query('UPDATE regular27.intake SET offer=$1, roster_imported_at=now(), roster_file=$2, next_number=8',
      [JSON.stringify(offer), sheet])
  })

  async function board() {
    const response = await regularAdmin(new Request(origin), admin)
    assert.equal(response.status, 200)
    return response.json()
  }
  async function onsite(info = student) {
    const { classes } = await adminBoard(db)
    const { registration } = await confirmOnsite(db, randomUUID(), {
      student: info, classId: classes[0].classId,
      evidence: { kind: 'roster', reference: '검수 명단' }, checkedBy: '실장',
    })
    return { registrationId: registration.id, studentKey: registration.studentKey }
  }
  it('웹과 안내 설정이 다르거나 연결이 끊기면 전용 링크를 소진하지 않고 복구 후 한 번만 보낸다',async()=>{
    const target=await onsite()
    const blocked=async check=>assert.rejects(run(target,undefined,settings,check),/^Error: WELCOME_WEB_NOT_READY$/)
    for (const change of [
      {enabled:false},{clientSecret:''},{clientId:''},{followup:false},{sheetId:'wrong-roster'},
      {cardUrl:'https://docs.google.com/forms/d/editor/edit'},
      {notionUrl:undefined},{notionUrl:settings.notionUrl.replace('guide','outdated')},
    ]) await blocked((url,init)=>discordStudent(new Request(url,init),{...webPorts,...change}))
    await blocked(async()=>{throw Error('network-private')})
    await blocked(async()=>new Response(null,{status:204}))
    await blocked(async()=>new Response('login page'))
    await blocked((url,init)=>webCheck(url,{...init,body:JSON.stringify({...JSON.parse(init.body),roster:'X'.repeat(43)})}))
    assert.equal(messages.length,0)
    for (const table of ['discord_links','discord_sessions','welcome_messages']) {
      assert.equal((await db.query('SELECT 1 FROM regular27.'+table)).rows.length,0)
    }
    let checks=0
    const recover=()=>run(target,undefined,settings,async(url,init)=>{
      checks++
      assert.equal(url,origin+'/api/regular/discord')
      assert.equal(init.redirect,'error')
      assert.equal(init.credentials,'omit')
      const body=JSON.parse(init.body)
      assert.deepEqual(Object.keys(body).sort(),['action','guide','roster'])
      assert.equal(body.action,'readiness')
      for (const value of [student.studentPhone,student.name,sheet,target.registrationId,settings.notionUrl]) {
        assert.ok(!init.body.includes(value))
      }
      const response=await webCheck(url,init)
      assert.equal(response.headers.get('set-cookie'),null)
      assert.equal(await response.text(),'')
      return response
    })
    assert.equal(await recover(),'accepted')
    assert.equal(await recover(),'empty')
    assert.equal(checks,1)
    assert.equal(messages.length,1)
  })

  it('사전 확인 도중 담당자가 링크를 먼저 발급하면 발송을 건너뛴다',async()=>{
    const target=await onsite()
    assert.equal(await run(target,undefined,settings,async(url,init)=>{
      await issueDiscord(db,target.registrationId,target.studentKey,false)
      return webCheck(url,init)
    }),'empty')
    assert.equal(messages.length,0)
    assert.equal((await board()).registrations[0].welcome.status,'manual')
  })
  async function web(classId = 'online') {
    const request = randomUUID()
    const input = { student, classId, payerPhone }
    const { snapshot } = await previewWeb(db, input)
    const { id } = await registerWeb(db, request, input, snapshot,
      { productId: offer.productId, version: offer.revision, agreed: true })
    const target = { registrationId: id, studentKey: 'R27-008' }
    const bills = []
    const payment = {
      accountId: 'fixture',
      async send(bill) { bills.push(bill); return 'SENT' },
      async read() {
        return { state: 'F', billId: bills[0].billId, amountWon: bills[0].amountWon, paidAt: new Date().toISOString() }
      },
    }
    assert.equal(await sendNextBill(db, payment, target), 'sent')
    assert.equal(bills[0].recipientPhone, payerPhone)
    const pay = async () => {
      await db.query('UPDATE regular27.bills SET next_check=now()')
      assert.equal(await pollNextPayment(db, payment, target), 'paid')
    }
    return { target, pay, receipt: () => readReceiptStatus(db, request, snapshot) }
  }

  async function openMessage() {
    assert.equal(messages.length, 1)
    const { phone, token, receiptId, studentLabel, courseName } = messages[0]
    assert.equal(phone, student.studentPhone)
    assert.equal(studentLabel,'가*생')
    assert.equal(courseName,'수리논술 오페론')
    assert.equal(messages[0].notionUrl,settings.notionUrl)
    assert.equal(messages[0].origin,origin)
    assert.match(token,/^[A-Za-z0-9_-]{43}$/)
    const { session, view } = await openDiscord(db, token)
    assert.equal(view.status, 'login')
    const { rows } = await db.query('SELECT * FROM regular27.welcome_messages')
    assert.equal(rows.length, 1)
    assert.equal(rows[0].receipt_id, receiptId)
    assert.equal(rows[0].message_id, accepted.messageId)
    const exposed = JSON.stringify([rows, await board(), view])
    for (const secret of [token, session, student.studentPhone, student.guardianPhone, payerPhone])
      assert.ok(!exposed.includes(secret))
    return { session, view }
  }

  for (const classId of ['online', 'sat']) {
    it('홈페이지 ' + (classId === 'online' ? '온라인' : '현강') + '은 첫 수납 후 학생 번호에만 전용 링크와 공통 노션을 한 번에 보낸다', async () => {
      const { target, pay, receipt } = await web(classId)
      assert.equal(await receipt(), 'waiting')
      assert.equal(await run(), 'empty')
      assert.equal(messages.length, 0)
      await pay()
      assert.equal(await run({ ...target, registrationId: randomUUID() }), 'empty')
      assert.equal(await run({ ...target, studentKey: 'R27-009' }), 'empty')
      assert.equal(await run({ from: '2099-01-01T00:00:00Z' }), 'empty')
      assert.equal(await run(target), 'accepted')
      assert.equal(await run(), 'empty')
      const { view } = await openMessage()
      assert.equal(view.lms, 'pending')
      assert.equal(messages[0].kind,classId==='online'?'online':'offline')
      assert.equal(messages[0].classLabel,view.classLabel)
      assert.equal(view.classLabel, classId === 'online' ? '온라인' : '검수관 · 토요일 오전')
      const { registrations: [row], billing } = await board()
      assert.equal(row.rosterState, 'pending')
      assert.equal(row.discord.status, 'issued')
      assert.equal(row.welcome.status, 'accepted')
      assert.equal(row.card.status, 'waiting')
      assert.equal(row.card.shipping, classId === 'online' ? 'pending' : 'pickup')
      assert.equal(billing.length, 1)
      assert.equal(await receipt(), 'paid')
    })
  }

  it('웹 수납 뒤 학생 번호가 청구 번호로 바뀌면 링크와 안내 발송을 보류한다', async () => {
    const { target, pay } = await web()
    await pay()
    await db.query('UPDATE regular27.students SET student_phone=$1 WHERE student_key=$2', [payerPhone, target.studentKey])
    assert.equal(await run(target), 'empty')
    assert.equal(await run(), 'empty')
    assert.equal(messages.length, 0)
    assert.deepEqual((await db.query('SELECT registration_id FROM regular27.discord_links')).rows, [])
  })

  it('현장 명단 확인 후 청구 없이 안내하고 발송 응답 전에 다른 작업자가 실행돼도 중복되지 않는다', async () => {
    const target = await onsite()
    let reservation, concurrent, during, reissueError
    const result = await run(target, async () => {
      reservation = (await db.query('SELECT state, receipt_id FROM regular27.welcome_messages')).rows
      concurrent = await run()
      during = (await board()).registrations[0]
      try { await issueDiscord(db, target.registrationId, target.studentKey, true) }
      catch (error) { reissueError = error.code }
      return accepted
    })
    assert.equal(result, 'accepted')
    assert.deepEqual(reservation, [{ state: 'sending', receipt_id: messages[0].receiptId }])
    assert.equal(concurrent, 'empty')
    assert.equal(during.welcome.status, 'sending')
    assert.equal(during.discord.canIssue, false)
    assert.equal(reissueError, 'conflict')
    assert.equal(await run(target), 'empty')
    assert.equal((await openMessage()).view.lms, 'pending')
    assert.deepEqual((await db.query('SELECT * FROM regular27.bills')).rows, [])
  })

  for (const [reason, reply] of [
    ['응답 유실', async message => { throw Error(message.token) }],
    ['접수 거절', async () => ({ accepted: false })],
    ['접수 번호 누락', async () => ({ accepted: true })],
  ]) {
    it('발송 ' + reason + ' 시 자동 재발송을 차단하고 다른 학생은 처리한다', async () => {
      const first = await onsite()
      assert.equal(await run(first, reply), 'review')
      assert.equal(await run(), 'empty')
      const { registrations: [row] } = await board()
      assert.equal(row.welcome.status, 'review')
      assert.ok(!JSON.stringify(row).includes('#link='))
      const other = { name: '두 번째 학생', studentPhone: '01000004444' }
      await onsite(other)
      assert.equal(await run(), 'accepted')
      assert.equal(await run(first), 'empty')
      assert.deepEqual(messages.map(m => m.phone), [student.studentPhone, other.studentPhone])
      assert.notEqual(messages[0].receiptId, messages[1].receiptId)
    })
  }

  it('직원이 발급한 링크와 학생 세션을 자동 안내로 교체하지 않는다', async () => {
    const target = await onsite()
    const { token } = await issueDiscord(db, target.registrationId, target.studentKey, false)
    const { session } = await openDiscord(db, token)
    assert.equal(await run(target), 'empty')
    assert.equal(await run(), 'empty')
    assert.equal(messages.length, 0)
    assert.equal((await board()).registrations[0].welcome.status, 'manual')
    assert.equal((await readDiscord(db, session)).status, 'login')
    assert.equal((await openDiscord(db, token)).view.status, 'login')
  })

  it('발송 중단은 확인 필요로 표시하고 수동 재발급 이후 도착한 응답으로 결과를 바꾸지 않는다', async () => {
    const { registrationId, studentKey } = await onsite()
    let stalled, concurrent, replacement
    const result = await run(batch, async () => {
      await db.query("UPDATE regular27.welcome_messages SET reserved_at=now()-interval '3 minutes'")
      stalled = (await board()).registrations[0]
      concurrent = await run()
      replacement = await issueDiscord(db, registrationId, studentKey, true)
      return accepted
    })
    assert.equal(stalled.welcome.status, 'review')
    assert.ok(stalled.welcome.issue)
    assert.equal(stalled.discord.canIssue, true)
    assert.equal(concurrent, 'empty')
    assert.equal(result, 'review')
    assert.deepEqual((await db.query('SELECT state, reason, message_id FROM regular27.welcome_messages')).rows,
      [{ state: 'review', reason: 'interrupted', message_id: null }])
    const first = messages[0].token
    await assert.rejects(openDiscord(db, first), { code: 'invalid' })
    assert.equal((await openDiscord(db, replacement.token)).view.status, 'login')
    assert.equal(await run(), 'empty')
    assert.equal(messages.length, 1)
  })

  it('명단이나 안내 주소가 잘못되면 발송·링크 발급·카드 조회를 시작하지 않는다', async () => {
    const target = await onsite()
    for (const patch of [
      { sheetId: 'other-roster' },
      { origin: 'http://regular.example.test' },
      { notionUrl: settings.notionUrl.replace('notion.site', 'notion.site.example.test') },
    ]) await assert.rejects(run(target, undefined, { ...settings, ...patch }))
    let reads = 0
    await assert.rejects(syncCards(db, 'other-roster', async () => {
      reads++
      return new Map()
    }))
    assert.equal(reads, 0)
    assert.equal(messages.length, 0)
    assert.equal((await board()).registrations[0].discord.status, 'waiting')
    assert.equal(await run(target), 'accepted')
  })

  it('문자 예약을 저장하지 못하면 링크도 취소하고 발송하지 않는다', async () => {
    const target = await onsite()
    await db.exec('ALTER TABLE regular27.welcome_messages ADD CONSTRAINT reject_reservation CHECK (false)')
    try {
      await assert.rejects(run(target))
    } finally {
      await db.exec('ALTER TABLE regular27.welcome_messages DROP CONSTRAINT reject_reservation')
    }
    assert.equal(messages.length, 0)
    assert.equal((await board()).registrations[0].discord.status, 'waiting')
    assert.equal(await run(target), 'accepted')
    await openMessage()
  })

  it('미납 학생을 카드로 확정하지 않고 확정 후에는 카드 정정만 반영한다', async () => {
    const { target, pay, receipt } = await web()
    const { studentKey } = target
    let candidates = []
    const sync = (status, shipping, reason = null) => syncCards(db, sheet, async students => {
      candidates = students
      return new Map([[studentKey, { status, shipping, reason }]])
    })
    const cards = async () => (await db.query('SELECT status, shipping, reason FROM regular27.card_checks')).rows
    assert.equal(await sync('submitted', 'provided'), 'empty')
    assert.deepEqual(candidates, [])
    assert.deepEqual(await cards(), [])
    assert.equal(await receipt(), 'waiting')
    assert.equal(await run(), 'empty')
    await pay()
    await sync('missing', 'pending')
    assert.deepEqual(candidates, [{ studentKey, ...student, classId: 'online', mode: 'online', classLabel: '온라인' }])
    assert.deepEqual(await cards(), [{ status: 'missing', shipping: 'pending', reason: null }])
    assert.equal((await board()).registrations[0].discord.status, 'waiting')
    assert.equal(messages.length, 0)
    assert.equal(await run(), 'accepted')
    const { session } = await openMessage()
    for (const [status, shipping, reason] of [
      ['review', 'pending', 'class'],
      ['submitted', 'incomplete', null],
      ['submitted', 'provided', null],
    ]) {
      await sync(status, shipping, reason)
      assert.deepEqual(await cards(), [{ status, shipping, reason }])
      const { registrations: [row], billing } = await board()
      assert.equal(row.card.status, status)
      assert.equal(row.card.shipping, shipping)
      assert.equal(row.welcome.status, 'accepted')
      assert.equal(row.lms.status, 'pending')
      assert.equal(row.discord.status, 'issued')
      assert.equal(billing.length, 1)
      assert.equal(await run(target), 'empty')
    }
    assert.equal((await readDiscord(db, session)).status, 'login')
    assert.equal(messages.length, 1)
    assert.equal(await receipt(), 'paid')
  })

  it('응답 순서가 바뀌어도 관리번호별로 상태를 구분하고 현강 교재는 카드 유무와 관계없이 현장 수령으로 표시한다', async () => {
    const one = await onsite()
    const two = await onsite({ name: '다른 학생', studentPhone: '01000004444' })
    await syncCards(db, sheet, async () => new Map([
      [two.studentKey, { status: 'submitted', shipping: 'pickup', reason: null }],
      [one.studentKey, { status: 'missing', shipping: 'pickup', reason: null }],
    ]))
    const { registrations } = await board()
    const card = target => registrations.find(r => r.id === target.registrationId).card
    assert.equal(card(one).status, 'missing')
    assert.equal(card(two).status, 'submitted')
    for (const row of registrations) {
      assert.equal(row.card.shipping, 'pickup')
      assert.equal(row.discord.status, 'waiting')
      assert.equal(row.lms.status, 'pending')
    }
    assert.equal(messages.length, 0)
  })

  it('카드 대조 중 원본 등록이 달라지면 이전 학생의 판정은 남기지 않는다', async () => {
    const target=await onsite()
    await assert.rejects(syncCards(db,sheet,async()=>{
      await db.query("UPDATE regular27.students SET name='변경된 이름' WHERE student_key=$1",[target.studentKey])
      return new Map([[target.studentKey,{status:'submitted',shipping:'pickup',reason:null}]])
    }),/CARD_SYNC_UNCONFIRMED/)
    assert.equal((await db.query('SELECT * FROM regular27.card_checks')).rows.length,0)
    assert.equal((await board()).registrations[0].card.status,'waiting')
  })

  it('디스코드 설정이 없어도 관리자는 학생카드를 확인할 수 있다', async () => {
    await onsite()
    const response=await regularAdmin(new Request(origin),{...admin,discordSheet:undefined,rosterSheet:sheet})
    const data=await response.json()
    assert.equal(data.discordUnavailable,true)
    assert.equal(data.registrations[0].card.status,'waiting')
    assert.equal(data.registrations[0].discord,undefined)
  })

  it('현장 수강 알림톡 형식과 접수번호를 대조하고 다른 건의 성공 응답을 거부한다',async()=>{
    const target=await onsite()
    let payload
    const qa={...settings,origin:'https://regular27-link-check-production.up.railway.app'}
    const check=(url,init)=>discordStudent(new Request(url,init),{...webPorts,origin:qa.origin})
    const provider=solapiAlimtalkProvider({...qa,apiKey:'fixture',apiSecret:'fixture',pfId:'test-profile',
      templates:{online:'web',offline:'campus',reissue:'again'},
      fetcher:async(_url,options)=>{
        payload=JSON.parse(options.body)
        return Response.json({groupInfo:{count:{registeredSuccess:1,registeredFailed:0}},
          messageList:[{messageId:'mock-ata',statusCode:'2000',customFields:{pkjmathReceiptId:randomUUID()}}]})
      }})
    assert.equal(await runNextWelcome(db,provider,qa,target,check),'review')
    assert.equal(payload.allowDuplicates,false)
    assert.equal(payload.messages.length,1)
    assert.equal(payload.messages[0].to,student.studentPhone)
    assert.equal(payload.messages[0].type,'ATA')
    assert.equal(payload.messages[0].kakaoOptions.templateId,'campus')
    assert.equal(payload.messages[0].kakaoOptions.variables['#{학생명}'],'가*생')
    assert.equal(payload.messages[0].kakaoOptions.variables['#{수강반}'],'검수관 · 토요일 오전')
    assert.equal(payload.messages[0].kakaoOptions.disableSms,true)
    assert.ok(!JSON.stringify(payload).includes(student.name))
    assert.equal(await runNextWelcome(db,provider,qa,target,check),'empty')
  })

  it('학생카드 최초 조회가 15분 이상 지연되면 관리자에게만 알리고 첫 조회가 되면 경고를 해제한다', async () => {
    const { target, pay } = await web()
    await pay()
    assert.equal(await run(target), 'accepted')
    const { session, view } = await openMessage()
    const staff = async () => (await board()).registrations[0].card
    const learner = () => studentFollowup(db, session, view, webPorts)
    await db.query("UPDATE regular27.registrations SET confirmed_at=now()-interval '14 minutes'")
    assert.deepEqual(await staff(), { status: 'waiting', shipping: 'pending', issue: null, checkedAt: null })
    await db.query("UPDATE regular27.registrations SET confirmed_at=now()-interval '15 minutes'")
    const delayed = await staff()
    assert.equal(delayed.status, 'waiting')
    assert.equal(delayed.checkedAt, null)
    assert.match(delayed.issue, /15분/)
    const waiting = await learner()
    assert.deepEqual(waiting.card, { status: 'waiting', shipping: 'pending' })
    assert.equal(waiting.cardUrl, undefined)
    assert.equal(waiting.status, 'login')
    assert.equal(await syncCards(db, sheet, async () => new Map([
      [target.studentKey, { status: 'submitted', shipping: 'provided', reason: null }],
    ])), 'checked')
    const recovered = await staff()
    assert.equal(recovered.issue, null)
    assert.ok(recovered.checkedAt)
    assert.deepEqual((await learner()).card, { status: 'submitted', shipping: 'provided' })
    assert.equal(messages.length, 1)
  })

  it('카드 조회가 실패하거나 오래되면 기존 미제출 표시를 조회 대기로 바꾸고 복구 후 새 결과를 표시한다', async () => {
    const { target, pay } = await web()
    await pay()
    const card = async () => (await board()).registrations[0].card
    const check = async (status, shipping) => syncCards(db, sheet, async () =>
      new Map([[target.studentKey, { status, shipping, reason: null }]]))
    assert.equal(await check('missing', 'pending'), 'checked')
    assert.equal((await card()).status, 'missing')
    await assert.rejects(syncCards(db, sheet, async () => { throw Error(student.studentPhone) }),
      { message: 'CARD_SYNC_UNCONFIRMED' })
    const failed = await card()
    assert.equal(failed.status, 'waiting')
    assert.ok(failed.issue)
    assert.ok(!JSON.stringify(failed).includes(student.studentPhone))
    assert.equal(await run(target), 'accepted')
    assert.equal(await check('submitted', 'provided'), 'checked')
    const recovered = await card()
    assert.equal(recovered.status, 'submitted')
    assert.equal(recovered.shipping, 'provided')
    assert.equal(recovered.issue, null)
    await db.query("UPDATE regular27.card_checks SET checked_at=now()-interval '16 minutes'")
    const stale = await card()
    assert.equal(stale.status, 'waiting')
    assert.equal(stale.shipping, 'pending')
    assert.ok(stale.issue)
    assert.equal(await run(), 'empty')
    assert.equal(messages.length, 1)
  })
})

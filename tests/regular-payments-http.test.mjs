import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { PGlite } from '@electric-sql/pglite'
import { operonStudent } from '../.regular-build/lib/regular/operon-http.js'
import { makeOperon, paidOperonOnlineTarget } from '../.regular-build/lib/regular/operon.js'
import { sendNextBill, pollNextPayment } from '../.regular-build/lib/regular/billing.js'
import { payssamBillingProvider } from '../.regular-build/lib/daechion/payssam.js'
import { payssamCallback } from '../.regular-build/lib/daechion/payssam-callback.js'

const origin = 'https://intake.example.test'
const callbackUrl = origin + '/api/daechion/payssam/notification'
const apiKey = 'fixture-only'
const scope = { studentKey: 'R27-008' }
const student = { name: '결제 검수', studentPhone: '01000001111', guardianPhone: '01000002222' }
const settings = {
  onlineTuition: 400000, offlineTuition: 800000, textbookFee: 39000,
  lectureId: '111', lessonId: '211', offlineLectureIds: ['111'],
  classes: [{ classId: 'sat', campus: '검수관', schedule: '토요일 오전' }],
}
const catalog = { tenantId: 'qa', lectures: [
  { id: '111', name: '검수 전용', opened: true, lessons: [
    { id: '211', name: '1~4주' }, { id: '212', name: '5~8주' },
  ] },
] }

// Use the actual V1 serializer and response decoder. Only the transport is simulated.
function gateway({ lostAck = false } = {}) {
  const sent = [], reads = []
  const answer = { appr_state: 'W' }
  const provider = payssamBillingProvider({
    apiKey, callbackUrl, member: 'fixture-member', merchant: 'fixture-merchant',
    async fetcher(url, init) {
      const data = JSON.parse(init.body)
      if (new URL(url).pathname === '/if/bill/send') {
        sent.push(data.bill)
        if (lostAck) throw Error('test response dropped')
        return Response.json({ code: '0000', bill_id: data.bill.bill_id, hash: data.bill.hash })
      }
      if (new URL(url).pathname !== '/if/bill/read') return new Response(null, { status: 404 })
      reads.push(data.bill_id)
      return Response.json({ code: '0000', bill_id: data.bill_id, ...answer })
    },
  })
  const approve = (price = sent[0].price) => {
    Object.assign(answer, { appr_state: 'F', appr_price: price, appr_dt: new Date().toISOString() })
  }
  return { provider, sent, reads, approve }
}

describe('오페론 신청부터 결제선생 첫 수납까지', () => {
  const db = new PGlite()
  const ports = { origin, enabled: true, publicEnabled: true, intakeEnabled: true, run: fn => fn(db) }
  let version
  before(async () => {
    for (const file of ['001_initial.sql', '002_billing.sql', '003_lms.sql'])
      await db.exec(readFileSync(new URL('../db/regular/' + file, import.meta.url), 'utf8'))
  })
  after(async () => db.close())
  async function publish(config) {
    const offer = makeOperon(config, catalog, true)
    await db.query('UPDATE regular27.intake SET offer=$1, roster_imported_at=now()', [JSON.stringify(offer)])
    version = offer.revision
  }
  beforeEach(async () => {
    await db.exec('TRUNCATE regular27.students CASCADE; UPDATE regular27.intake SET next_number=8;')
    await publish(settings)
  })

  async function post(input, status, key = randomUUID()) {
    const request = new Request(origin + '/api/regular/operon', {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', 'Idempotency-Key': key },
      body: JSON.stringify(input),
    })
    const response = await operonStudent(request, ports)
    assert.equal(response.status, status)
    return response.json()
  }
  async function register(patch = {}) {
    const body = { version, classId: 'online', student, ...patch }
    const { quote } = await post({ ...body, action: 'quote' }, 200)
    const form = { ...body, action: 'register', agreed: true, snapshot: quote.snapshot }
    const key = randomUUID()
    assert.deepEqual(await post(form, 201, key), { duplicate: false })
    return {
      key, snapshot: quote.snapshot, retry: () => post(form, 200, key),
      status: () => post({ action: 'status', snapshot: quote.snapshot }, 200, key),
    }
  }
  const poll = async provider => {
    await db.query('UPDATE regular27.bills SET next_check=now() WHERE next_check IS NOT NULL')
    await pollNextPayment(db, provider, scope)
  }
  const result = async () => (await db.query(`SELECT r.id, r.state, r.month, r.paid_amount,
    r.paid_on::text, b.bill_id, b.phase, b.reason, b.paid_at,
    (SELECT count(*)::int FROM regular27.roster_jobs) AS jobs
    FROM regular27.registrations r LEFT JOIN regular27.bills b ON b.registration_id=r.id
    WHERE r.student_key=$1`, [scope.studentKey])).rows[0]

  for (const [label, patch, phone, amount] of [
    ['온라인 기본 보호자', {}, student.guardianPhone, 439000],
    ['보호자가 없는 학생 본인', { student: { ...student, guardianPhone: null } }, student.studentPhone, 439000],
    ['현강 별도 청구처', { classId: 'sat', payerPhone: '01000003333' }, '01000003333', 839000],
  ]) {
    it(label + ' 번호에 신청 당시 수강료와 교재비를 한 번만 청구한다', async () => {
      const { provider, sent, approve, reads } = gateway()
      const { retry, status } = await register(patch)
      assert.deepEqual(await status(), { status: 'processing' })
      await publish({ ...settings, onlineTuition: 300000, offlineTuition: 600000, textbookFee: 1000 })
      await sendNextBill(db, provider, scope)
      assert.deepEqual(await retry(), { duplicate: true })
      await sendNextBill(db, provider, scope)
      assert.equal(sent.length, 1)
      const bill = sent[0]
      assert.match(bill.bill_id, /^8\d{19}$/)
      assert.equal(bill.phone, phone)
      assert.equal(bill.member_nm, student.name)
      assert.equal(bill.price, String(amount))
      assert.equal(bill.callbackURL, callbackUrl)
      const pending = await result()
      assert.equal(pending.bill_id, bill.bill_id)
      assert.equal(pending.phase, 'waiting')
      assert.deepEqual(await status(), { status: 'waiting' })
      assert.equal(pending.jobs, 0)
      assert.equal(pending.month, null)
      approve()
      await poll(provider)
      const paid = await result()
      assert.equal(paid.state, 'confirmed')
      assert.equal(paid.phase, 'paid')
      assert.deepEqual(await status(), { status: 'paid' })
      assert.equal(paid.paid_amount, amount)
      assert.ok(paid.paid_at)
      assert.equal(paid.month, paid.paid_on.slice(0, 7))
      assert.equal(paid.jobs, 1)
      assert.deepEqual(reads, [bill.bill_id])
      const target = await paidOperonOnlineTarget(db, paid.id, catalog)
      if (patch.classId === 'sat') assert.equal(target, null)
      else assert.equal(target.lessonId, settings.lessonId)
    })
  }

  it('같은 신청의 접수 번호와 확인값이 모두 맞아야 진행 상태만 보여 준다', async () => {
    const { provider, sent } = gateway()
    const a = await register()
    const b = await register({ student: { name: '다른 검수', studentPhone: '01000004444' } })
    await post({ action: 'status', snapshot: a.snapshot }, 404, b.key)
    await post({ action: 'status', snapshot: b.snapshot }, 404, a.key)
    await sendNextBill(db, provider, scope)
    await sendNextBill(db, provider, scope)
    assert.deepEqual(await a.status(), { status: 'waiting' })
    assert.deepEqual(await b.status(), { status: 'processing' })
    assert.deepEqual(sent.map(bill => bill.phone), [student.guardianPhone])
  })

  it('발송 응답이 유실돼도 같은 번호를 조회하고 중복 발송·명단 등록을 막는다', async () => {
    const { provider, sent, approve, reads } = gateway({ lostAck: true })
    const { status } = await register()
    await sendNextBill(db, provider, scope)
    const first = await result()
    assert.equal(first.phase, 'uncertain')
    assert.deepEqual(await status(), { status: 'processing' })
    assert.equal(first.jobs, 0)
    await sendNextBill(db, provider, scope)
    approve()
    await poll(provider)
    await sendNextBill(db, provider, scope)
    await poll(provider)
    assert.equal(sent.length, 1)
    assert.deepEqual(reads, [sent[0].bill_id])
    const recovered = await result()
    assert.equal(recovered.bill_id, first.bill_id)
    assert.equal(recovered.phase, 'paid')
    assert.equal(recovered.jobs, 1)
  })

  it('위조 통보를 거부하고 인증된 승인 통보도 결제 조회가 미납이면 확정하지 않는다', async () => {
    const { provider, sent, approve, reads } = gateway()
    await register()
    await sendNextBill(db, provider, scope)
    const notify = apikey => payssamCallback(new Request(callbackUrl, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apikey, bill_id: sent[0].bill_id, appr_state: 'F',
        appr_price: sent[0].price, appr_dt: new Date().toISOString() }),
    }), { DAECHION_PAYSSAM_CALLBACK_ENABLED: 'true', PAYSSAM_API_KEY: apiKey })
    assert.equal((await notify('wrong-fixture')).status, 401)
    assert.equal((await notify(apiKey)).status, 200)
    assert.equal((await result()).paid_amount, null)
    await poll(provider)
    const pending = await result()
    assert.equal(pending.phase, 'waiting')
    assert.equal(pending.jobs, 0)
    assert.equal(await paidOperonOnlineTarget(db, pending.id, catalog), null)
    approve()
    await poll(provider)
    assert.equal((await result()).phase, 'paid')
    assert.deepEqual(reads, [sent[0].bill_id, sent[0].bill_id])
  })

  it('교재비가 빠진 승인 건을 보류하고 명단·수강 권한 대상으로 넘기지 않는다', async () => {
    const { provider, sent, approve, reads } = gateway()
    const { status } = await register()
    await sendNextBill(db, provider, scope)
    approve(String(settings.onlineTuition))
    await poll(provider)
    assert.deepEqual(reads, [sent[0].bill_id])
    const held = await result()
    assert.equal(held.phase, 'review')
    assert.equal(held.reason, 'amount')
    assert.deepEqual(await status(), { status: 'review' })
    assert.equal(held.paid_at, null)
    assert.equal(held.paid_amount, null)
    assert.equal(held.jobs, 0)
    assert.equal(await paidOperonOnlineTarget(db, held.id, catalog), null)
  })
})

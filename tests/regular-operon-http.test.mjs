import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { PGlite } from '@electric-sql/pglite'
import { operonAdmin, operonStudent } from '../.regular-build/lib/regular/operon-http.js'
import { paidOperonOnlineTarget } from '../.regular-build/lib/regular/operon.js'
import { adminBoard, confirmOnsite, reserveFirstBill, verifyFirstPayment } from '../.regular-build/lib/regular/ledger.js'

const origin = 'https://intake.example.test'
const settings = {
  onlineTuition: 30200, offlineTuition: 50400, textbookFee: 2100,
  lectureId: '914001', lessonId: '912003', offlineLectureIds: ['914001', '914002'],
  classes: [
    { classId: 'sat', campus: '가상관', schedule: '토요반 오전' },
    { classId: 'sun', campus: '가상관', schedule: '일요반 오후' },
  ],
}
const catalog = { tenantId: 'test-academy', lectures: [
  { id: '914001', opened: true, name: '가상 강의 1', lessons: [
    { id: '912003', name: '1~4주' }, { id: '912002', name: '5~8주' }, { id: '912004', name: '9~12주' },
  ] },
  { id: '914002', opened: true, name: '가상 강의 2', lessons: [{ id: '913003', name: '1~4주' }] },
] }
const contact = { student: { name: '검수 학생', studentPhone: '01000001111', guardianPhone: null },
  payerPhone: '01000002222', classId: 'online' }
const request = (path, method, input, headers) => new Request(origin + path, {
  method, headers: { Origin: origin, 'Content-Type': 'application/json', ...headers },
  body: input === undefined ? undefined : JSON.stringify(input),
})
const verify = async (promise, expected, student = false) => {
  const response = await promise
  assert.equal(response.status, expected)
  assert.match(response.headers.get('Cache-Control'), /no-store/)
  const result = await response.json()
  if (expected >= 400) assert.ok(result.error)
  if (student) assert.doesNotMatch(JSON.stringify(result),
    /tenantId|lectureIds?|lessonId|test-academy|\b(?:91400[12]|91200[2345]|913003|0100000\d{4})\b|검수 학생|studentKey|consentAt/)
  return result
}

describe('오페론 관리자 설정과 학생 신청 경로', () => {
  const db = new PGlite()
  let ports
  before(async () => {
    for (const name of ['001_initial.sql', '002_billing.sql', '003_lms.sql']) {
      await db.exec(readFileSync(new URL('../db/regular/' + name, import.meta.url), 'utf8'))
    }
  })
  after(async () => db.close())
  beforeEach(async () => {
    await db.exec(`TRUNCATE regular27.lms_grants, regular27.lms_jobs, regular27.roster_jobs, regular27.requests, regular27.bills,
      regular27.registrations, regular27.students;
      UPDATE regular27.intake SET offer=NULL, next_number=8, roster_imported_at=now();`)
    ports = { origin, enabled: true, publicEnabled: true, intakeEnabled: true,
      authed: async () => true, run: fn => fn(db), catalog: async () => structuredClone(catalog) }
  })
  const admin = (method, body, expected = 200, options = {}) => verify(operonAdmin(
    request('/api/admin/regular/operon' + (options.lectures ? '/lectures' : ''), method, body, options.headers),
    ports, options.lectures), expected)
  const student = (body, expected = 200, { preview = false, key, headers } = {}) => verify(operonStudent(
    request('/api/regular/operon' + (preview ? '?preview=1' : ''), body ? 'POST' : 'GET', body,
      { ...(key ? { 'Idempotency-Key': key } : {}), ...headers }), ports), expected, true)
  const save = (version = null, published = false, config = settings, expected = 200) =>
    admin('PUT', { version, published, settings: config }, expected)
  const publish = async (version, config = settings) => {
    const draft = await save(version, false, config)
    return save(draft.version, true, config)
  }
  const quote = (version, patch = {}) => ({ action: 'quote', version, ...contact, ...patch })
  const form = async (version, patch = {}, preview = false) => {
    const body = quote(version, patch)
    const { quote: result } = await student(body, 200, { preview })
    return { ...body, action: 'register', agreed: true, snapshot: result.snapshot }
  }
  const counts = async () => (await db.query(`SELECT
    (SELECT count(*)::int FROM regular27.students) AS students,
    (SELECT count(*)::int FROM regular27.registrations) AS registrations,
    (SELECT count(*)::int FROM regular27.requests) AS requests,
    (SELECT count(*)::int FROM regular27.bills) AS bills,
    (SELECT count(*)::int FROM regular27.roster_jobs) AS jobs`)).rows[0]
  const none = { students: 0, registrations: 0, requests: 0, bills: 0, jobs: 0 }

  it('권한·출처·형식 오류는 DB와 대치온에 도달하기 전에 차단한다', async () => {
    const calls = []
    ports.run = async () => { calls.push('db') }
    ports.catalog = async () => { calls.push('lms') }
    ports.enabled = false
    await admin('GET', undefined, 404)
    await student(undefined, 404, { preview: true })
    ports.enabled = true
    ports.authed = async () => false
    await admin('GET', undefined, 401, { lectures: true })
    await save(null, false, settings, 401)
    await student(undefined, 404, { preview: true })
    ports.authed = async () => true
    const foreign = { headers: { Origin: 'https://other.example.test' } }
    await admin('PUT', { version: null, published: false, settings }, 403, foreign)
    await admin('PATCH', { version: randomUUID() }, 403, foreign)
    await student(quote(randomUUID()), 403, foreign)
    const status = { action: 'status', snapshot: 'a'.repeat(64) }
    const key = randomUUID()
    await student(status, 403, { ...foreign, key })
    await student(status, 403, { preview: true, key })
    await student(status, 400)
    await student(status, 400, { key: 'invalid' })
    await student({ ...status, snapshot: 'bad' }, 400, { key })
    await student({ ...status, student: contact.student }, 400, { key })
    await student(quote(randomUUID()), 415, { headers: { 'Content-Type': 'text/plain' } })
    await student(quote(randomUUID(), { classId: 'a'.repeat(9000) }), 413)
    await save(null, false, { ...settings, tenantId: 'other' }, 400)
    await save(null, false, { ...settings, month: '2027-02' }, 400)
    ports.publicEnabled = false
    await student(undefined, 404)
    await student(quote(randomUUID()), 404)
    await student(status, 404, { key })
    assert.deepEqual(calls, [])
  })

  it('비공개 설정은 로그인한 관리자만 금액까지 미리볼 수 있고 신청은 불가능하다', async () => {
    ports.publicEnabled = ports.intakeEnabled = false
    assert.deepEqual((await admin('GET', undefined, 200, { lectures: true })).lectures, catalog.lectures)
    assert.equal((await admin('GET')).settings, null)
    const draft = await save()
    assert.deepEqual(draft.settings, settings)
    assert.equal(draft.published, false)
    const { offer } = await student(undefined, 200, { preview: true })
    assert.equal(offer.preview, true)
    assert.equal(offer.accepting, false)
    assert.ok(!('month' in offer))
    const preview = await form(draft.version, {}, true)
    await student(preview, 403, { preview: true, key: randomUUID() })
    ports.publicEnabled = ports.intakeEnabled = true
    await student(undefined, 404)
    await student(preview, 404, { key: randomUUID() })
    assert.deepEqual(await counts(), none)
  })

  it('공개 전에 차시를 다시 검증하고 대치온 연결이 끊겨도 관리자 비공개 전환은 가능하다', async () => {
    await save(null, false, { ...settings, lessonId: '912002' }, 400)
    const draft = await save()
    const fresh = ports.catalog
    const reordered = await fresh()
    reordered.lectures[0].lessons.reverse()
    ports.catalog = async () => reordered
    await save(draft.version, true, settings, 400)
    await save(draft.version, true, { ...settings, lessonId: '912004' }, 409)
    ports.catalog = async () => ({ ...catalog, lectures: catalog.lectures.slice(1) })
    await save(draft.version, true, settings, 400)
    assert.equal((await admin('GET')).version, draft.version)
    ports.catalog = fresh
    const live = await save(draft.version, true)
    ports.catalog = async () => { throw Error('unavailable') }
    await admin('PATCH', { version: draft.version }, 409)
    assert.equal((await student()).offer.accepting, true)
    const hidden = await admin('PATCH', { version: live.version })
    assert.equal(hidden.published, false)
    await student(undefined, 404)
  })

  it('신청 스위치와 초기 명단 준비가 모두 필요하며 관리자 로그인이 없어도 공개된 수업을 조회한다', async () => {
    const { version } = await publish()
    ports.authed = async () => false
    const input = await form(version)
    ports.intakeEnabled = false
    assert.equal((await student()).offer.accepting, false)
    await student(input, 409, { key: randomUUID() })
    ports.intakeEnabled = true
    await db.query('UPDATE regular27.intake SET roster_imported_at=NULL')
    assert.equal((await student()).offer.accepting, false)
    await student(quote(version), 409)
    await student(input, 409, { key: randomUUID() })
    assert.deepEqual(await counts(), none)
  })

  it('온라인과 두 현강 반의 서버 금액에 필수 교재비를 한 번만 더한다', async () => {
    const { version } = await publish()
    for (const [classId, label, mode, tuition] of [
      ['online', '온라인', 'online', 30200], ['sat', '가상관 · 토요반 오전', 'offline', 50400],
      ['sun', '가상관 · 일요반 오후', 'offline', 50400],
    ]) {
      const { quote: price } = await student(quote(version, { classId }))
      assert.match(price.snapshot, /^[a-f0-9]{64}$/)
      assert.deepEqual(price, { classLabel: label, mode, tuition,
        textbookFee: 2100, total: tuition + 2100, snapshot: price.snapshot })
    }
    assert.deepEqual(await counts(), none)
  })

  it('청구 번호를 생략하면 보호자 번호 또는 학생 번호로 저장하고 확인 이후 수신처 변경을 막는다', async () => {
    const { version } = await publish()
    const guardianPhone = '01000003333'
    const applicant = { ...contact.student, guardianPhone }
    const input = await form(version, { student: applicant, payerPhone: undefined })
    await student(quote(version, { student: applicant, payerPhone: 'invalid' }), 400)
    await student({ ...input, payerPhone: applicant.studentPhone }, 409, { key: randomUUID() })
    await student({ ...input, student: contact.student }, 409, { key: randomUUID() })
    assert.deepEqual(await counts(), none)
    await student(input, 201, { key: randomUUID() })
    const second = { ...contact.student, studentPhone: '01000004444' }
    await student(await form(version, { classId: 'sat', student: second, payerPhone: undefined }), 201,
      { key: randomUUID() })
    const { rows } = await db.query('SELECT web_quote FROM regular27.registrations ORDER BY student_key')
    assert.deepEqual(rows.map(({ web_quote }) => web_quote.payerPhone), [guardianPhone, second.studentPhone])
    assert.deepEqual(rows.map(({ web_quote }) => web_quote.student), [applicant, second])
  })

  it('금액·연결 강의 주입, 동의 누락, 확인 이후 연락처·반 변경은 접수하지 않는다', async () => {
    const { version } = await publish()
    for (const patch of [{ total: 1 }, { lectureId: '1' }, { lessonId: '912002' }, { month: '2027-02' },
      { classId: 'none' }, { payerPhone: 'invalid' }])
      await student(quote(version, patch), 400)
    const input = await form(version)
    await student(input, 400)
    for (const patch of [{ agreed: false }, { agreed: undefined }, { tuition: 1 }, { month: '2027-03' }, { lessonId: '912004' }])
      await student({ ...input, ...patch }, 400, { key: randomUUID() })
    for (const patch of [{ payerPhone: '01000003333' }, { classId: 'sun' }, { snapshot: '0'.repeat(64) }])
      await student({ ...input, ...patch }, 409, { key: randomUUID() })
    assert.deepEqual(await counts(), none)
  })

  it('견적 이후 같은 가격에 첫 차시만 바뀌어도 새 조건을 안내하고 재확인 전까지 접수하지 않는다', async () => {
    const { version } = await publish()
    const stale = await form(version)
    const hidden = await admin('PATCH', { version })
    await student(stale, 404, { key: randomUUID() })
    const refreshed = await ports.catalog()
    refreshed.lectures[0].lessons[0] = { id: '912005', name: '1~4주' }
    ports.catalog = async () => refreshed
    const next = await publish(hidden.version, { ...settings, lessonId: '912005' })
    for (const old of [quote(version), stale, { ...stale, version: next.version }]) {
      const { offer } = await student(old, 409, { key: randomUUID() })
      assert.ok(!('month' in offer))
      assert.equal(offer.version, next.version)
    }
    assert.deepEqual(await counts(), none)
    await student(await form(next.version), 201, { key: randomUUID() })
    const { rows: [saved] } = await db.query('SELECT month, section, web_quote FROM regular27.registrations')
    assert.equal(saved.month, null)
    assert.ok(!('month' in saved.web_quote))
    assert.equal(saved.section.lessonId, '912005')
  })

  it('첫 차시가 그대로여도 수강료를 변경하면 새 금액 확인 후에만 접수한다', async () => {
    const { version } = await publish()
    const stale = await form(version)
    const hidden = await admin('PATCH', { version })
    const next = await publish(hidden.version, { ...settings, onlineTuition: 33000 })
    const { offer } = await student(stale, 409, { key: randomUUID() })
    assert.equal(offer.onlineTuition, 33000)
    assert.deepEqual(await counts(), none)
    await student(await form(next.version), 201, { key: randomUUID() })
    const { rows: [saved] } = await db.query('SELECT month, section, web_quote FROM regular27.registrations')
    assert.equal(saved.month, null)
    assert.equal(saved.section.lessonId, settings.lessonId)
    assert.equal(saved.web_quote.total, 35100)
  })

  it('같은 접수 키와 견적으로만 상태를 조회하고 접수를 닫아도 재청구하지 않는다', async () => {
    const { version } = await publish()
    const input = await form(version)
    const key = randomUUID()
    const status = { action: 'status', snapshot: input.snapshot }
    await student(status, 404, { key })
    await student(input, 201, { key })
    await student(status, 404, { key: randomUUID() })
    await student({ ...status, snapshot: 'b'.repeat(64) }, 404, { key })
    await admin('PATCH', { version })
    ports.intakeEnabled = false
    ports.authed = async () => false
    ports.catalog = async () => assert.fail('대치온 조회 금지')
    const saved = await counts()
    assert.deepEqual(await student(status, 200, { key }), { status: 'processing' })
    assert.deepEqual(await student(status, 200, { key }), { status: 'processing' })
    assert.deepEqual(await counts(), saved)
    ports.run = async () => { throw Error('private-receipt-data') }
    const result = await student(status, 503, { key })
    assert.doesNotMatch(JSON.stringify(result), /private-receipt-data/)
  })

  it('현강 신청을 현장 등록으로 전환한 뒤 학생에게 추가 청구나 수납 완료로 표시하지 않는다', async () => {
    const { version } = await publish()
    const input = await form(version, { classId: 'sat' })
    const key = randomUUID()
    await student(input, 201, { key })
    const { classes } = await adminBoard(db)
    await confirmOnsite(db, randomUUID(), {
      classId: classes[0].classId, student: input.student,
      checkedBy: '검수 담당자', evidence: { kind: 'roster', reference: '현장 명단' },
    })
    assert.deepEqual(await student({ action: 'status', snapshot: input.snapshot }, 200, { key }), { status: 'onsite' })
    assert.equal((await counts()).bills, 0)
  })

  it('학생에게 청구 번호나 내부 검토 사유를 노출하지 않고 상태만 돌려준다', async () => {
    const { version } = await publish()
    const input = await form(version)
    const key = randomUUID()
    await student(input, 201, { key })
    const { rows: [{ id }] } = await db.query('SELECT id FROM regular27.registrations')
    await reserveFirstBill(db, id, 'fixture', '80000000000000000001')
    const check = () => student({ action: 'status', snapshot: input.snapshot }, 200, { key })
    await db.query("UPDATE regular27.bills SET phase='uncertain', next_check=now(), reason='send_unknown'")
    assert.deepEqual(await check(), { status: 'processing' })
    await db.query("UPDATE regular27.bills SET phase='waiting', sent_at=now(), reason=NULL")
    assert.deepEqual(await check(), { status: 'waiting' })
    await db.query("UPDATE regular27.bills SET phase='review', next_check=NULL, reason='amount'")
    assert.deepEqual(await check(), { status: 'review' })
    assert.deepEqual(await counts(), { students: 1, registrations: 1, requests: 1, bills: 1, jobs: 0 })
  })

  it('2월 25일 온라인 수납 확인 즉시 시트 처리 전에도 1~4주와 공통 자료실만 대상이 된다', async () => {
    const { version } = await publish()
    const input = await form(version)
    const key = randomUUID()
    await student(input, 201, { key })
    const { rows: [{ id }] } = await db.query('SELECT id FROM regular27.registrations')
    const billId = '00000000000000000025'
    await reserveFirstBill(db, id, 'fixture', billId)
    await db.query("UPDATE regular27.bills SET reserved_at='2027-02-25T09:00:00+09:00' WHERE registration_id=$1", [id])
    assert.equal(await paidOperonOnlineTarget(db, id, catalog), null)
    const payment = { accountId: 'fixture', read: async () => ({
      billId, amountWon: 32300, state: 'F', paidAt: '20270225100000',
    }) }
    await verifyFirstPayment(db, id, payment, Date.parse('2027-02-25T10:00:03+09:00'))
    assert.deepEqual(await student({ action: 'status', snapshot: input.snapshot }, 200, { key }), { status: 'paid' })
    assert.deepEqual(await paidOperonOnlineTarget(db, id, catalog), {
      studentKey: 'R27-008', tenantId: catalog.tenantId, lectureId: settings.lectureId,
      lessonId: '912003', commonLibrary: true,
    })
    assert.equal((await db.query('SELECT month FROM regular27.registrations')).rows[0].month, '2027-02')
    assert.equal((await db.query('SELECT state FROM regular27.roster_jobs')).rows[0].state, 'pending')
    const reordered = structuredClone(catalog)
    reordered.lectures[0].lessons.reverse()
    await assert.rejects(paidOperonOnlineTarget(db, id, reordered), /첫 차시/)
    await assert.rejects(paidOperonOnlineTarget(db, id, { ...catalog, tenantId: 'other' }), /대치온/)
  })

  it('응답 유실 후 같은 요청은 한 번만 저장하며 최초 현강 범위와 청구처를 보존한다', async () => {
    const { version } = await publish()
    const input = await form(version, { classId: 'sun' })
    const key = randomUUID()
    assert.deepEqual(await student(input, 201, { key }), { duplicate: false })
    assert.deepEqual(await student(input, 200, { key }), { duplicate: true })
    await student(input, 409, { key: randomUUID() })
    await student({ ...input, classId: 'sat' }, 409, { key })
    const hidden = await admin('PATCH', { version })
    await publish(hidden.version, { ...settings, offlineLectureIds: ['914001'] })
    assert.deepEqual(await student(input, 200, { key }), { duplicate: true })
    assert.deepEqual(await counts(), { students: 1, registrations: 1, requests: 1, bills: 0, jobs: 0 })
    const { rows: [saved] } = await db.query('SELECT * FROM regular27.registrations')
    assert.equal(saved.state, 'waiting')
    assert.equal(saved.month, null)
    assert.ok(!('month' in saved.web_quote))
    assert.equal(saved.paid_amount, null)
    assert.deepEqual(saved.section.lectureIds, settings.offlineLectureIds)
    assert.equal(saved.web_quote.total, 52500)
    assert.equal(saved.web_quote.payerPhone, contact.payerPhone)
    assert.deepEqual(saved.web_quote.student, contact.student)
    assert.ok(Number.isFinite(Date.parse(saved.web_quote.consentAt)))
  })
})

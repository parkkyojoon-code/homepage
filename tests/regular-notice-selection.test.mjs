import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { operonStudent } from '../.regular-build/lib/regular/operon-http.js'
import { makeOperon } from '../.regular-build/lib/regular/operon.js'
import { confirmWeb, parseWeb, quoteWeb } from '../.regular-build/lib/regular/policy.js'

const student = { name: '가상 학생', studentPhone: '01000001111', guardianPhone: '01000002222' }
const contact = { student, classId: 'online' }
const offer = makeOperon({
  onlineTuition: 10000, offlineTuition: 20000, textbookFee: 5000,
  lectureId: '10', lessonId: '11', offlineLectureIds: ['10'],
  classes: [{ classId: 'sat', campus: '검수관', schedule: '토요일' }],
}, { tenantId: 'fixture', lectures: [
  { id: '10', name: '검수', opened: true, lessons: [{ id: '11', name: '첫 차시' }] },
] }, true)

test('학생·보호자·직접 입력 알림톡 번호는 청구 번호, 학생 정보, 수강료와 독립적이다', () => {
  for (const classId of ['online', 'sat']) {
    for (const payerPhone of [undefined, student.studentPhone, '01000003333']) {
      const original = { ...contact, classId, payerPhone }
      const legacy = quoteWeb(offer, original)
      assert.equal(Object.hasOwn(legacy, 'noticePhone'), false)
      assert.equal(Object.hasOwn(parseWeb(original), 'noticePhone'), false)
      for (const noticePhone of [student.studentPhone, student.guardianPhone, '010-0000 4444']) {
        const chosen = { ...original, noticePhone }
        const quote = quoteWeb(offer, chosen)
        assert.equal(quote.payerPhone, payerPhone ?? student.guardianPhone)
        assert.equal(quote.noticePhone, noticePhone.replace(/[ -]/g, ''))
        assert.deepEqual(quote.student, student)
        assert.equal(quote.total, legacy.total)
        assert.notEqual(quote.snapshot, legacy.snapshot)
        assert.throws(() => confirmWeb(offer, original, quote.snapshot), { code: 'OFFER_CHANGED' })
      }
    }
  }
  const noGuardian = quoteWeb(offer, { ...contact, student: { ...student, guardianPhone: null }, noticePhone: '01000004444' })
  assert.equal(noGuardian.payerPhone, student.studentPhone)
  assert.equal(noGuardian.noticePhone, '01000004444')
})

test('잘못된 수신 번호는 다른 연락처로 바꾸지 않고 거절한다', () => {
  for (const noticePhone of ['', ' ', null, 1000001111, '0100000444', '01000004444\n', '01000004444,01000005555']) {
    assert.throws(() => parseWeb({ ...contact, noticePhone }), { code: 'INVALID_WEB' })
  }
  assert.throws(() => parseWeb({ ...contact, student: { ...student, noticePhone: student.studentPhone } }), { code: 'INVALID_WEB' })
})

test('신청 확인·확정·재시도에 같은 수신 번호를 사용하고 응답에는 번호를 노출하지 않는다', async t => {
  const db = new PGlite()
  t.after(() => db.close())
  for (const migration of ['001_initial', '002_billing', '003_lms']) {
    await db.exec(readFileSync(new URL('../db/regular/' + migration + '.sql', import.meta.url), 'utf8'))
  }
  await db.query('UPDATE regular27.intake SET offer=$1,roster_imported_at=now()', [JSON.stringify(offer)])
  const origin = 'https://example.test'
  const ports = { origin, publicEnabled: true, intakeEnabled: true, run: fn => fn(db) }
  const post = async (body, status, key = randomUUID()) => {
    const res = await operonStudent(new Request(origin + '/api/regular/operon', {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', 'Idempotency-Key': key },
      body: JSON.stringify(body),
    }), ports)
    assert.equal(res.status, status)
    const result = await res.json()
    assert.doesNotMatch(JSON.stringify(result), /0100000\d{4}|가상 학생/)
    return result
  }
  const request = { ...contact, version: offer.revision, action: 'quote', noticePhone: '010-0000-4444' }
  await post({ ...request, noticePhone: 'invalid' }, 400)
  const { quote } = await post(request, 200)
  const confirm = { ...request, action: 'register', snapshot: quote.snapshot, agreed: true, noticePhone: '01000004444' }
  await post({ ...confirm, noticePhone: student.guardianPhone }, 409)
  const key = randomUUID()
  assert.deepEqual(await post(confirm, 201, key), { duplicate: false })
  assert.deepEqual(await post({ ...confirm, noticePhone: '010 0000 4444' }, 200, key), { duplicate: true })
  await post({ ...confirm, noticePhone: student.studentPhone }, 409, key)
  const { rows } = await db.query(`SELECT student_phone, guardian_phone,
    web_quote->>'payerPhone' AS payer, web_quote->>'noticePhone' AS notice
    FROM regular27.registrations JOIN regular27.students USING(student_key)`)
  assert.deepEqual(rows, [{ student_phone: student.studentPhone, guardian_phone: student.guardianPhone,
    payer: student.guardianPhone, notice: confirm.noticePhone }])
})

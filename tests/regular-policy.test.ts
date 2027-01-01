import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  confirmWeb, parseOffer, parseOnsite, parseStudent, quoteWeb, RegularPolicyError, type RegularOffer,
} from '../lib/regular/policy'

const applicant = { name: '  검수   학생  ', studentPhone: '010-0000-0011' }
const student = { name: '검수 학생', studentPhone: '01000000011', guardianPhone: null }
const roster = { kind: 'roster', reference: '명단 1행' }
const receipt = { kind: 'receipt', reference: '별도 수납 1', paidOn: '2026-12-31', amount: 1001 }
const desk = { student: applicant, classId: 'section-a', checkedBy: '실장', evidence: roster }
const online = {
  mode: 'online', classId: 'web', enabled: true, tenantId: 'qa', lectureId: '11', lessonId: '1105',
} as const
const offline = { mode: 'offline', classId: 'section-a', enabled: true, campus: '예시', schedule: '토 09:00' } as const
const offer: RegularOffer = {
  productId: 'product', year: 2027, revision: 'revision-1', visible: true,
  onlineTuition: 100901, offlineTuition: 220502, textbookFee: 38007,
  sections: [online, offline, { ...offline, classId: 'section-b', campus: '다른 캠퍼스' }],
}
const web = { student: applicant, classId: 'web' }
const rejects = (code: RegularPolicyError['code']) => (error: unknown) =>
  error instanceof RegularPolicyError && error.code === code

test('정규 등록 · 학생 이름과 번호를 정규화하고 보호자 입력을 강제하지 않는다', () => {
  assert.deepEqual(parseStudent(applicant), student)
  for (const guardianPhone of [undefined, null, '', '  ']) {
    assert.deepEqual(parseStudent({ ...applicant, guardianPhone }), student)
  }
  assert.equal(parseStudent({ ...applicant, guardianPhone: '010 0000 0022' }).guardianPhone, '01000000022')
  for (const bad of [null, '0100000', '01100000011', '01000000011x', 1000000011, '\n01000000011']) {
    assert.throws(() => parseStudent({ ...applicant, studentPhone: bad }), rejects('INVALID_STUDENT'))
  }
  for (const name of [' ', '\n학생', '123', '가'.repeat(81)]) {
    assert.throws(() => parseStudent({ ...applicant, name }), rejects('INVALID_STUDENT'))
  }
  assert.throws(() => parseStudent({ ...applicant, guardianPhone: 'abc' }), rejects('INVALID_STUDENT'))
  assert.throws(() => parseStudent({ ...applicant, payerPhone: student.studentPhone }), rejects('INVALID_STUDENT'))
})

test('현장 명단 확인과 실제 수납을 구분하고 명단의 월을 직접 지정할 수 없다', () => {
  assert.deepEqual(parseOnsite(desk), { ...desk, student })
  assert.deepEqual(parseOnsite({ ...desk, evidence: receipt }), { ...desk, student, evidence: receipt })
  for (const extra of [{ month: '2027-01' }, { payerPhone: student.studentPhone }, { paid: true }, { status: 'PAID' },
    { origin: 'web' }, { staff: 'admin' }, { mode: 'online' }, { web: true }, { amount: 100 }]) {
    assert.throws(() => parseOnsite({ ...desk, ...extra }), rejects('INVALID_ONSITE'))
  }
  for (const evidence of [{ ...roster, amount: 100 }, { ...roster, paidOn: receipt.paidOn },
    { ...receipt, status: 'PAID' }, { ...receipt, kind: 'web' }, { kind: 'receipt' }, null]) {
    assert.throws(() => parseOnsite({ ...desk, evidence }), rejects('INVALID_ONSITE'))
  }
})

test('현장 등록 · 반·근거·원 단위 금액·달력상 유효한 날짜를 검사한다', () => {
  assert.equal(parseOnsite({ ...desk, checkedBy: '  담당자   ' }).checkedBy, '담당자')
  for (const checkedBy of [undefined, '', ' ', '실장\n', '가'.repeat(41)]) {
    assert.throws(() => parseOnsite({ ...desk, checkedBy }), rejects('INVALID_ONSITE'))
  }
  for (const month of ['2027-1', '2027-00', '2027-13', '2027-01-01', '0000-01']) {
    assert.throws(() => parseOnsite({ ...desk, month }), rejects('INVALID_ONSITE'))
  }
  for (const classId of [null, '', ' ', 'a b', 'a'.repeat(101)]) {
    assert.throws(() => parseOnsite({ ...desk, classId }), rejects('INVALID_ONSITE'))
  }
  for (const reference of ['', ' ', '명단\r', '교실\t3', '영수증\u0000', '명단\u200b', '가'.repeat(201)]) {
    assert.throws(() => parseOnsite({ ...desk, evidence: { ...roster, reference } }), rejects('INVALID_ONSITE'))
  }
  for (const amount of [0, -1, 1.5, '1000', NaN, Infinity, 2147483648]) {
    assert.throws(() => parseOnsite({ ...desk, evidence: { ...receipt, amount } }), rejects('INVALID_ONSITE'))
  }
  for (const paidOn of ['2027-02-29', '2027-04-31', '2027-05-01T00:00Z', '2026-1-1', '0000-01-01']) {
    assert.throws(() => parseOnsite({ ...desk, evidence: { ...receipt, paidOn } }), rejects('INVALID_ONSITE'))
  }
  assert.doesNotThrow(() => parseOnsite({ ...desk, evidence: { ...receipt, paidOn: '2024-02-29' } }))
})

test('웹 최초 결제 · 수강 방식별 금액과 공통 필수 교재비를 한 번만 합산한다', () => {
  const first = quoteWeb(offer, web)
  assert.equal(first.payerPhone, student.studentPhone)
  assert.equal(first.total, 138908)
  assert.equal('month' in first, false)
  assert.deepEqual(first.section, online)
  for (const classId of ['section-a', 'section-b']) {
    const quote = quoteWeb(offer, { ...web, classId, payerPhone: '010 0000 0033' })
    assert.equal(quote.mode, 'offline')
    assert.equal(quote.payerPhone, '01000000033')
    assert.deepEqual(quote.student, student)
    assert.equal(quote.tuition, 220502)
    assert.equal(quote.textbookFee, 38007)
    assert.equal(quote.total, 258509)
  }
})

test('청구 번호는 보호자를 우선하고 직접 선택한 번호가 있어도 학생과 보호자 정보는 유지한다', () => {
  const withGuardian = { ...web, student: { ...applicant, guardianPhone: '010-0000-0022' } }
  const first = quoteWeb(offer, withGuardian)
  assert.equal(first.payerPhone, '01000000022')
  assert.deepEqual(first.student, { ...student, guardianPhone: '01000000022' })
  assert.equal(confirmWeb(offer, { ...withGuardian, payerPhone: '010 0000 0022' }, first.snapshot).payerPhone,
    first.payerPhone)
  for (const payerPhone of [student.studentPhone, '01000000033']) {
    const explicit = { ...withGuardian, payerPhone }
    const quote = quoteWeb(offer, explicit)
    assert.equal(quote.payerPhone, payerPhone)
    assert.deepEqual(quote.student, first.student)
    assert.throws(() => confirmWeb(offer, explicit, first.snapshot), rejects('OFFER_CHANGED'))
  }
  for (const guardianPhone of [undefined, null, '', '  ']) {
    assert.equal(quoteWeb(offer, { ...web, student: { ...applicant, guardianPhone } }).payerPhone, student.studentPhone)
  }
  for (const payerPhone of ['', ' ', '010123']) {
    assert.throws(() => quoteWeb(offer, { ...withGuardian, payerPhone }), rejects('INVALID_WEB'))
  }
})

test('웹 최초 결제 · 학생이 금액·차시·수납 결과를 지정하거나 청구 번호를 잘못 입력하면 거부한다', () => {
  for (const extra of [{ total: 1 }, { lessonId: '1106' }, { month: '2027-06' }, { paid: true },
    { payerPhone: ' ' }, { payerPhone: '123' }, { evidence: roster }]) {
    assert.throws(() => quoteWeb(offer, { ...web, ...extra }), rejects('INVALID_WEB'))
  }
})

test('웹 판매 · 비공개, 반 중복, 온라인 매핑 누락, 잘못된 가격에서는 청구액을 만들지 않는다', () => {
  assert.deepEqual(parseOffer(offer), offer)
  assert.throws(() => parseOffer({ ...offer, month: '2027-05' }), rejects('OFFER_UNAVAILABLE'))
  assert.throws(() => parseOffer({ ...offer, sections: [online, offline, offline] }), rejects('OFFER_UNAVAILABLE'))
  assert.throws(() => quoteWeb({ ...offer, sections: [{ ...online, enabled: false }, offline] }, web),
    rejects('OFFER_UNAVAILABLE'))
  for (const sections of [[], [offline], [{ ...online, enabled: false }], [online, { ...online, enabled: false }],
    [{ ...online, lessonId: '' }], [{ ...online, lectureId: '0' }], [{ ...online, tenantId: '' }]]) {
    assert.throws(() => quoteWeb({ ...offer, sections }, web), rejects('OFFER_UNAVAILABLE'))
  }
  for (const patch of [{ visible: false }, { textbookFee: 0 }, { onlineTuition: 0.1 },
    { textbookFee: -1 }, { onlineTuition: 2147483647 }, { revision: '' }]) {
    assert.throws(() => quoteWeb({ ...offer, ...patch }, web), rejects('OFFER_UNAVAILABLE'))
  }
  assert.throws(() => quoteWeb({ ...offer, sections: [{ ...offline, campus: ' ' }] },
    { ...web, classId: offline.classId }), rejects('OFFER_UNAVAILABLE'))
})

test('확인한 조건은 입력 순서에 의존하지 않으며 같은 금액의 첫 차시 변경도 재확인한다', () => {
  const { snapshot } = quoteWeb(offer, web)
  const normalized = { classId: 'web', student: { studentPhone: student.studentPhone, name: student.name } }
  assert.equal(confirmWeb(offer, normalized, snapshot).snapshot, snapshot)
  for (const patch of [{ revision: 'revision-2' }, { productId: 'another' },
    { onlineTuition: offer.onlineTuition - 1, textbookFee: offer.textbookFee + 1 },
    { sections: [{ ...online, lessonId: '1106' }] }, { sections: [{ ...online, tenantId: 'other' }] }]) {
    assert.throws(() => confirmWeb({ ...offer, ...patch }, web, snapshot), rejects('OFFER_CHANGED'))
  }
  assert.throws(() => confirmWeb(offer, { ...web, payerPhone: '01000000033' }, snapshot), rejects('OFFER_CHANGED'))
  const original = { ...online }
  const saved = quoteWeb({ ...offer, sections: [original] }, web)
  Object.assign(original, { lessonId: '1106' })
  assert.deepEqual(saved.section, online)
})

test('오류에 학생 이름·연락처나 입력한 확인 근거를 노출하지 않는다', () => {
  assert.throws(() => parseOnsite({ ...desk, evidence: { ...roster, reference: '개인메모\n' } }), error => {
    assert.ok(error instanceof RegularPolicyError)
    assert.doesNotMatch(error.message + JSON.stringify(error), /검수|010|개인메모/)
    return true
  })
})

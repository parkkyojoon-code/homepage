import assert from 'node:assert/strict'
import test from 'node:test'
import { emptyFields, readFields, fieldsForEdit, editRequest } from '../.regular-build/app/admin/regular/registration-form.js'

const direct = {
  ...emptyFields,
  name: ' 검수학생 ',
  studentPhone: '010 0000 0001',
  guardianPhone: '010-0000-0002',
  reference: ' 현장 명단 ',
  checkedBy: ' 담당자 ',
}
const web = {
  id: 'test-record', version: 8, source: 'web',
  student: { name: '검수학생', studentPhone: '01000000001', guardianPhone: '01000000002' },
  noticePhone: '01000000001', evidence: null, checkedBy: null,
}

test('직접 등록의 알림톡 수신자는 학생이 기본이며 보호자와 별도 번호를 구분한다', () => {
  assert.deepEqual(readFields(direct, true), {
    student: web.student, noticePhone: web.noticePhone, checkedBy: '담당자',
    evidence: { kind: 'roster', reference: '현장 명단' },
  })
  assert.equal(readFields({ ...direct, recipient: 'guardian' }, true).noticePhone, web.student.guardianPhone)
  assert.equal(readFields({ ...direct, recipient: 'other', other: '010-0000-0003' }, true).noticePhone, '01000000003')
  for (const patch of [
    { recipient: 'guardian', guardianPhone: '' },
    { recipient: 'other', other: '011 0000 0003' },
    { guardianPhone: web.student.studentPhone },
    { checkedBy: ' ' }, { reference: '' }, { studentPhone: '010000' },
  ]) assert.equal(typeof readFields({ ...direct, ...patch }, true), 'string')
})

test('수납 근거로 전환할 때 금액과 일자를 확인하고 수납 상태 차이를 보여 준다', () => {
  const record = { ...web, source: 'onsite', checkedBy: '전임자', evidence: { kind: 'roster', reference: '현장 명단' } }
  const draft = { ...fieldsForEdit(record), checkedBy: '담당자', paid: true, paidOn: '2027-01-01', amount: '1000' }
  for (const patch of [{ amount: '0' }, { amount: '1.5' }, { paidOn: '' }])
    assert.equal(typeof editRequest(record, { ...draft, ...patch }, '수납 확인'), 'string')
  const { rows, payload } = editRequest(record, draft, '수납 확인')
  assert.deepEqual(rows.map(row => row[0]), ['수납 상태'])
  assert.deepEqual(payload.evidence, { kind: 'receipt', reference: '현장 명단', amount: 1000, paidOn: '2027-01-01' })
  assert.equal(fieldsForEdit(payload).amount, '1000')
})

test('홈페이지 결제는 수납 내역을 보내지 않고 학생 번호를 따라 바뀌는 수신 번호도 검토한다', () => {
  const draft = { ...fieldsForEdit(web), checkedBy: '담당자', studentPhone: '01000000003', paid: true, amount: '1000' }
  const { rows, payload } = editRequest(web, draft, ' 번호 정정 ')
  assert.deepEqual(rows.map(row => row[0]), ['학생 본인 번호', '알림톡 수신 번호'])
  assert.deepEqual(payload, {
    id: web.id, version: web.version, student: { ...web.student, studentPhone: draft.studentPhone },
    noticePhone: draft.studentPhone, checkedBy: '담당자', reason: '번호 정정', acknowledged: true,
  })
})

test('별도 수신 번호를 보존하고 담당자·수정 사유·실제 변경이 없으면 거절한다', () => {
  const record = { ...web, noticePhone: '01000000003' }
  const draft = { ...fieldsForEdit(record), checkedBy: '담당자' }
  assert.equal(draft.recipient, 'other')
  assert.equal(typeof editRequest(record, draft, '변경 없음'), 'string')
  const update = { ...draft, name: '검수학생수정' }
  for (const reason of ['  ', '가'.repeat(201)]) assert.equal(typeof editRequest(record, update, reason), 'string')
  assert.equal(typeof editRequest(record, { ...update, checkedBy: '' }, '이름 정정'), 'string')
  assert.equal(editRequest(record, update, '이름 정정').payload.noticePhone, record.noticePhone)
})

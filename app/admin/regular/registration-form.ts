export type Student = { name: string; studentPhone: string; guardianPhone: string | null }
export type Evidence = { kind: 'roster'; reference: string } |
  { kind: 'external'; reference: string } |
  { kind: 'receipt'; reference: string; amount: number; paidOn: string }

export interface RecordDetail {
  id: string
  version: number
  source: 'web' | 'onsite'
  student: Student
  noticePhone: string
  evidence: Evidence | null
  checkedBy: string | null
}

export type Recipient = 'student' | 'guardian' | 'other'
export const emptyFields = {
  name: '', studentPhone: '', guardianPhone: '', recipient: 'student' as Recipient, other: '',
  checkedBy: '', reference: '', paidOn: '', amount: '', paid: false, external: false,
}
export type Fields = typeof emptyFields
const clean = (v: string) => v.replace(/[ -]/g, '')
const phone = (v: string) => /^010\d{8}$/.test(v)
export const displayPhone = (value: string) => value.replace(/^(010)(\d{4})(\d{4})$/, '$1-$2-$3')

export function fieldsForEdit({ student, noticePhone, evidence }: RecordDetail): Fields {
  const recipient = noticePhone === student.studentPhone ? 'student' :
    noticePhone === student.guardianPhone ? 'guardian' : 'other'
  return {
    ...emptyFields, name: student.name, studentPhone: displayPhone(student.studentPhone),
    guardianPhone: student.guardianPhone ? displayPhone(student.guardianPhone) : '',
    recipient, other: recipient === 'other' ? displayPhone(noticePhone) : '',
    reference: evidence?.reference ?? '',
    ...(evidence?.kind === 'external' && { paid: true, external: true }),
    ...(evidence?.kind === 'receipt' && { paid: true, amount: String(evidence.amount), paidOn: evidence.paidOn }),
  }
}

export function resolveNotice(draft: Fields) {
  const value = draft.recipient === 'student' ? draft.studentPhone :
    draft.recipient === 'guardian' ? draft.guardianPhone : draft.other
  return clean(value)
}

export function readFields(draft: Fields, direct: boolean) {
  const name = draft.name.normalize('NFC').trim().replace(/\s+/g, ' ')
  const studentPhone = clean(draft.studentPhone)
  const guardianPhone = clean(draft.guardianPhone) || null
  const noticePhone = resolveNotice(draft)
  const checkedBy = draft.checkedBy.trim()
  if (!/\p{L}/u.test(name)) return '학생 이름을 입력해 주세요.'
  if (!phone(studentPhone) || (guardianPhone && !phone(guardianPhone))) return '연락처는 010으로 시작하는 11자리 번호를 입력해 주세요.'
  if (studentPhone === guardianPhone) return '학생과 보호자 번호가 같으면 보호자 연락처를 비워 주세요.'
  if (!phone(noticePhone)) return '알림톡을 받을 번호를 확인해 주세요. 보호자 번호가 없으면 학생 본인 또는 직접 입력을 선택해 주세요.'
  if (!checkedBy) return '확인 담당자 이름을 입력해 주세요.'
  const contact = { student: { name, studentPhone, guardianPhone }, noticePhone, checkedBy }
  if (!direct) return contact
  const reference = draft.reference.trim()
  if (!reference) return '확인 근거를 입력해 주세요.'
  if (draft.paid && draft.external) return { ...contact, evidence: { kind: 'external' as const, reference } }
  const amount = Number(draft.amount)
  if (draft.paid && (!draft.paidOn || !Number.isInteger(amount) || amount < 1 || amount > 2147483647))
    return '수납일과 실제 수납액을 확인해 주세요.'
  const evidence: Evidence = draft.paid
    ? { kind: 'receipt', reference, amount, paidOn: draft.paidOn }
    : { kind: 'roster', reference }
  return { ...contact, evidence }
}

export function editRequest(record: RecordDetail, draft: Fields, input: string) {
  const changes = readFields(draft, record.source === 'onsite')
  if (typeof changes === 'string') return changes
  const reason = input.trim()
  if (!reason || reason.length > 200) return '수정 사유를 1~200자로 입력해 주세요.'
  const evidence = 'evidence' in changes ? changes.evidence : null
  const previous = record.evidence
  const difference = [
    ['학생 이름', record.student.name, changes.student.name],
    ['학생 본인 번호', displayPhone(record.student.studentPhone), displayPhone(changes.student.studentPhone)],
    ['보호자 번호', displayPhone(record.student.guardianPhone || ''), displayPhone(changes.student.guardianPhone || '')],
    ['알림톡 수신 번호', displayPhone(record.noticePhone), displayPhone(changes.noticePhone)],
  ]
  if (record.source === 'onsite' && evidence) {
    const receipt = (e: Evidence | null) => e?.kind === 'receipt' ?
      '수납 확인 · ' + e.paidOn + ' · ' + e.amount.toLocaleString('ko-KR') + '원' :
      e?.kind === 'external' ? '외부 수납 확인' : '수납 미확인'
    difference.push(['수납 상태', receipt(previous), receipt(evidence)], ['확인 근거', previous?.reference ?? '', evidence.reference])
  }
  const rows = difference.filter(([,before,after]) => before !== after)
  if (!rows.length) return '수정할 항목을 변경한 뒤 다시 확인해 주세요.'
  return { rows, payload: { id: record.id, version: record.version, ...changes, reason, acknowledged: true } }
}

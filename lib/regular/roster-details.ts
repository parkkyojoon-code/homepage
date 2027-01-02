import type { RosterEntry } from './sheets'

// Only mutable projection values go here. No registration IDs, receipt
// references, addresses, staff notes or authentication data are copied.
export const detailHeadings = ['알림톡 수신 번호', '실제 수납액(원)', '수납일']
export const source = {
  sheetId: 270017,
  title: '정규반 자동 기록 원본',
  header: ['관리번호', '변경번호', '학생 이름', '학생 연락처', '보호자 연락처', '등록 근거', '수납 상태', ...detailHeadings],
  capacity: 15000,
}
type Value = string | number | null
export const literal = (v: Value) => v === null ? {} :
  { userEnteredValue: typeof v === 'string' ? { stringValue: v } : { numberValue: v } }
export const formula = (formulaValue: string) => ({ userEnteredValue: { formulaValue } })
export const key = 'INDEX($A:$A,ROW())'
export const details = (e: RosterEntry) => [e.noticePhone ?? null, e.noticePhone ? e.paidAmount ?? null : null,
  e.noticePhone ? e.paidOn ?? null : null]

export const sourceValues = (e: RosterEntry) => [e.studentName, e.studentPhone, e.guardianPhone,
  e.source === 'web' ? '홈페이지 결제' : e.paid ? '별도 수납' : '명단 확인',
  e.paid ? '확인' : '미확인', ...details(e)]

// The latest key is determined by the number of versions, not their physical
// order. Both the source and either display tab may be sorted independently.
// Formula inputs are constants and a validated R27 key, never user text.
export function projected(e: RosterEntry, field: number) {
  const tab = "'" + source.title + "'!"
  const latest = key + '&"#"&COUNTIF(' + tab + '$A$2:$A,' + key + ')'
  const lookup = 'VLOOKUP(' + latest + ',' + tab + '$B$2:$J,' + (field + 2) + ',FALSE)'
  return formula('=IF(' + key + '<>"' + e.studentKey + '","번호 대조",IFNA(LET(result,' +
    lookup + ',IF(result=0,"",result)),"번호 대조"))')
}

export function appendVersion(e: RosterEntry, version: number, create: boolean, masterGid: number) {
  const { sheetId, title, header } = source
  const data = [e.studentKey, e.studentKey + '#' + version, ...sourceValues(e)]
  const rows = (create ? [header, data] : [data]).map(values => ({ values: values.map(literal) }))
  // One external batch creates or advances this projection. The unique
  // named range also rejects a retry racing another writer at this version.
  const name = 'regular_log_' + e.studentKey.replace('-', '_') + '_' + version
  return [
    ...(create ? [
      { addSheet: { properties: { sheetId, title, hidden: true, gridProperties: { rowCount: 1000, columnCount: header.length } } } },
      { addProtectedRange: { protectedRange: { range: { sheetId }, description: '정규반 자동 기록 전용', warningOnly: false } } },
    ] : []),
    // Anchor on the master, so deleting the source leaves evidence of loss.
    { addNamedRange: { namedRange: { name, namedRangeId: name, range: { sheetId: masterGid,
      startRowIndex: 1, endRowIndex: 2, startColumnIndex: 0, endColumnIndex: 1 } } } },
    { appendCells: { sheetId, rows, fields: 'userEnteredValue' } },
  ]
}

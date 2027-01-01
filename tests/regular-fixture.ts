import assert from 'node:assert/strict'
import { publishRoster, type RosterEntry, type RosterTarget } from '../lib/regular/sheets'
import type { SheetsApi } from '../lib/daechion/sheets-publisher'

export const target: RosterTarget = { spreadsheetId: 'private_test_document_only', masterGid: 0, monthGid: 83 }
export const entry: RosterEntry = {
  id: '853bae9c-9a18-474f-bb34-85a65c741edb', studentKey: 'R27-008', studentName: '검수 학생',
  studentPhone: '01000000008', guardianPhone: '01000000028', month: '2027-01', classLabel: '검수 캠퍼스 토요일',
  mode: 'offline', source: 'onsite', paid: false, tuition: null,
}
export const otherId = '8336d3ab-9923-4afb-a06c-b78e2e07fe10'
type Marker = { namedRangeId: string; name: string; range: { sheetId: number } }
type Cell = { userEnteredValue?: { stringValue?: string; numberValue?: number; formulaValue?: string } }
type Change = { addNamedRange?: { namedRange: Marker }; appendCells?: { sheetId: number; rows: { values: Cell[] }[] } }
export const master = ['관리번호','학생 이름','학생 연락처','보호자 연락처','첫 수강월','등록 근거','대치온 계정','계정 등록일','학생카드','디스코드','본인 번호','비고']
export const monthly = ['관리번호','학생 이름','수강 방식','캠퍼스·반','수강료(원)','청구 상태','수납 상태','오페론 권한','학생카드','디스코드','본인 번호','비고']

export function fixture(monthCount = 1) {
  const tabs = ['전체 학생 명단', ...Array.from({length:monthCount},(_,i)=>'2027년 '+(i+1)+'월')].map((title, i) => ({
    properties: { title, sheetId: i ? target.monthGid+i-1 : target.masterGid, gridProperties: { rowCount: 1000, columnCount: 12 } },
    rows: [[...(i ? monthly : master)]] as (string | number)[][],
  }))
  const ranges: Marker[] = []
  const writes: Change[][] = []
  const flags = { lostReply: false, readFailure: false, silentlyLost: false, staleHeader: false }
  let calls = 0
  const api: SheetsApi = {
    async call(method, path, body) {
      calls++
      assert.ok(path.startsWith('/spreadsheets/' + target.spreadsheetId))
      if (flags.readFailure) throw Error(entry.studentPhone)
      if (method === 'GET' && path.includes('?fields=')) return {
        spreadsheetId: target.spreadsheetId, sheets: tabs.map(({ properties }) => ({ properties })),
        namedRanges: structuredClone(ranges),
      }
      if (method === 'GET' && path.includes('/values:batchGet?')) {
        const query = new URLSearchParams(path.split('?')[1])
        assert.equal(query.get('valueRenderOption'), 'UNFORMATTED_VALUE')
        const requested = query.getAll('ranges')
        assert.equal(requested.length, 2)
        return { spreadsheetId: target.spreadsheetId, valueRanges: requested.map((range,i) => {
          const tab=tabs.find(t=>range==="'" + t.properties.title + "'!A2:L1000")
          assert.ok(tab && (i===0)===(tab===tabs[0]))
          return { range: flags.staleHeader ? "'다른 월'!A2:L1000" : range, values: structuredClone(tab.rows) }
        }) }
      }
      assert.equal(method, 'POST')
      assert.equal(path, '/spreadsheets/' + target.spreadsheetId + ':batchUpdate')
      const { requests } = body as { requests: Change[] }
      writes.push(requests)
      const updates = requests.flatMap(r => r.addNamedRange ? [r.addNamedRange.namedRange] : [])
      if (updates.some(m => ranges.some(old => m.namedRangeId === old.namedRangeId || m.name === old.name))) {
        throw Error('named range already exists')
      }
      if (!flags.silentlyLost) {
        ranges.push(...updates)
        for (const { appendCells: change } of requests) {
          if (!change) continue
          const tab = tabs.find(t => t.properties.sheetId === change.sheetId)!
          const cells = change.rows[0].values
          const key = cells[0].userEnteredValue?.stringValue
          // Return calculated values as the Sheets API does.
          const values = cells.map(({ userEnteredValue: v }, i) => v?.formulaValue
            ? tab === tabs[0] ? '입력됨' : tabs[0].rows.find(r => r[0] === key)?.[i] ?? '번호 대조'
            : v?.stringValue ?? v?.numberValue ?? '')
          tab.rows.push(values)
        }
      }
      if (flags.lostReply) throw Error('attempt ' + entry.studentName + entry.studentPhone)
      return { spreadsheetId: target.spreadsheetId, replies: requests.map(() => ({})) }
    },
  }
  return { api, info: tabs.map(t => t.properties), all: tabs[0].rows, month: tabs[1].rows, months:tabs.slice(1).map(t=>t.rows), ranges,
    calls: () => calls, writes, flags, publish: (e: Partial<RosterEntry> = {}) => publishRoster(api, target, { ...entry, ...e }) }
}

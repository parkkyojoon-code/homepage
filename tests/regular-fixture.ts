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
type Change = {
  addNamedRange?: { namedRange: Marker }
  appendCells?: { sheetId: number; rows: { values: Cell[] }[] }
  appendDimension?: {sheetId:number;dimension:string;length:number}
  updateCells?: {
    start?:{sheetId:number;rowIndex:number;columnIndex:number}
    range?:{sheetId:number;startRowIndex:number;startColumnIndex:number;endRowIndex:number;endColumnIndex:number}
    rows:{values:Cell[]}[];fields:string
  }
}
export const master = ['관리번호','학생 이름','학생 연락처','보호자 연락처','첫 수강월','등록 근거','대치온 계정','계정 등록일','학생카드','디스코드','본인 번호','비고']
export const monthly = ['관리번호','학생 이름','수강 방식','캠퍼스·반','수강료(원)','청구 상태','수납 상태','오페론 권한','학생카드','디스코드','본인 번호','비고']

export function fixture(monthCount = 1) {
  const tabs = ['전체 학생 명단', ...Array.from({length:monthCount},(_,i)=>'2027년 '+(i+1)+'월')].map((title, i) => ({
    properties: { title, sheetId: i ? target.monthGid+i-1 : target.masterGid, gridProperties: { rowCount: 1000, columnCount: 12 } },
    rows: [[...(i ? monthly : master)]] as (string | number)[][],
  }))
  const ranges: Marker[] = []
  const writes: Change[][] = []
  const flags = { lostReply: false, readFailure: false, silentlyLost: false, staleHeader: false, delayLookup:false }
  // Preserve formulas separately from display values across row sorts.
  const inputs = new WeakMap<(number|string)[],Cell[]>()
  function rawCells(row:(number|string)[]):Cell[] {
    return Array.from(row,(value,i)=>{
      const v=inputs.get(row)?.[i]?.userEnteredValue
      if(v?.formulaValue)return {userEnteredValue:v}
      if(value===''||value===undefined||value===null)return {}
      return {userEnteredValue:typeof value==='number'?{numberValue:value}:{stringValue:value}}
    })
  }
  let calls = 0
  const api: SheetsApi = {
    async call(method, path, body) {
      calls++
      assert.ok(path.startsWith('/spreadsheets/' + target.spreadsheetId))
      if (flags.readFailure) throw Error(entry.studentPhone)
      if (method === 'GET' && path.includes('?fields=') && path.includes('&ranges=')) {
        const query = new URLSearchParams(path.split('?')[1])
        const sheets = query.getAll('ranges').map(range=>{
          const match = /^'([^']+)'!A(\d+):([FGLMNO])(\d+)$/.exec(range)
          assert.ok(match)
          const tab=tabs.find(t=>t.properties.title===match[1])
          assert.ok(tab)
          const startRow=Number(match[2])-1
          const endColumn=match[3].charCodeAt(0)-64
          assert.ok(endColumn<=tab.properties.gridProperties.columnCount)
          const rowData=tab.rows.slice(startRow-1,Number(match[4])-1).map(row=>({
            values:structuredClone(rawCells(row).slice(0,endColumn)),
          }))
          return {properties:tab.properties,data:[{startRow,startColumn:0,rowData}]}
        })
        return {spreadsheetId:target.spreadsheetId,sheets}
      }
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
          return { range: flags.staleHeader ? "'다른 월'!A2:L1000" : range, values:tab.rows.map(row=>row.slice(0,12)) }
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
          inputs.set(values,structuredClone(cells))
        }
        for(const {appendDimension:expand,updateCells: change} of requests) {
          if(expand){
            assert.equal(expand.dimension,'COLUMNS')
            const tab=tabs.find(t=>t.properties.sheetId===expand.sheetId)!
            tab.properties.gridProperties.columnCount+=expand.length
          }
          if(!change)continue
          assert.equal(change.fields,'userEnteredValue')
          const {start,range}=change
          const tab=tabs.find(t=>t.properties.sheetId===(start?.sheetId??range?.sheetId))!
          const rowIndex=start?.rowIndex??range!.startRowIndex
          const columnIndex=start?.columnIndex??range!.startColumnIndex
          if(range)assert.equal(range.endRowIndex-rowIndex,change.rows.length)
          change.rows.forEach(({values},offset)=>{
            if(range)assert.equal(range.endColumnIndex-columnIndex,values.length)
            assert.ok(columnIndex+values.length<=tab.properties.gridProperties.columnCount)
            const row=tab.rows[rowIndex-1+offset]
            const raw=rawCells(row)
            values.forEach((cell,i)=>{
              raw[columnIndex+i]=structuredClone(cell)
              const v=cell.userEnteredValue
              row[columnIndex+i]=v?.stringValue??v?.numberValue??''
            })
            inputs.set(row,raw)
            if(tab===tabs[0] && columnIndex===1 && !flags.delayLookup) {
              for(const monthly of tabs.slice(1)){
                const line=monthly.rows.find(r=>r[0]===row[0])
                if(line && inputs.get(line)?.[1].userEnteredValue?.formulaValue)line[1]=row[1]
              }
            }
          })
        }
      }
      if (flags.lostReply) throw Error('attempt ' + entry.studentName + entry.studentPhone)
      return { spreadsheetId: target.spreadsheetId, replies: requests.map(() => ({})) }
    },
  }
  return { api, info: tabs.map(t => t.properties), all: tabs[0].rows, month: tabs[1].rows, months:tabs.slice(1).map(t=>t.rows), ranges,
    calls: () => calls, writes, flags, inputs, publish: (e: Partial<RosterEntry> = {}) => publishRoster(api, target, { ...entry, ...e }) }
}

import { z } from 'zod'
import { setTimeout as pause } from 'node:timers/promises'
import { appendVersion, detailHeadings, details, formula, key, literal, projected, source, sourceValues } from './roster-details'
import type { SheetsApi } from '../daechion/sheets-publisher'

export interface RosterEntry {
  id: string
  studentKey: string
  studentName: string
  studentPhone: string
  guardianPhone: string | null
  month: string
  classLabel: string
  mode: 'online' | 'offline'
  source: 'onsite' | 'web'
  paid: boolean
  tuition: number | null
  managedLms?: boolean
  noticePhone?: string | null
  paidAmount?: number | null
  paidOn?: string | null
}

export interface RosterTarget {
  spreadsheetId: string
  masterGid: number
  monthGid: number
}

const masterTitle = '전체 학생 명단'
const masterHeader = ['관리번호','학생 이름','학생 연락처','보호자 연락처','첫 수강월','등록 근거','대치온 계정','계정 등록일','학생카드','디스코드','본인 번호','비고']
const monthHeader = ['관리번호','학생 이름','수강 방식','캠퍼스·반','수강료(원)','청구 상태','수납 상태','오페론 권한','학생카드','디스코드','본인 번호','비고']
const maxRows = 5000
const gid = z.number().int().min(0).max(2147483647)
const targetSchema = z.object({
  spreadsheetId: z.string().regex(/^[\w-]{20,200}$/), masterGid: gid, monthGid: gid,
}).refine(t => t.masterGid !== t.monthGid)
const phone = z.string().regex(/^010\d{8}$/)
const entrySchema = z.object({
  id: z.uuidv4(),
  studentKey: z.string().regex(/^R27-\d{3,10}$/).refine(key => Number(key.slice(4)) >= 8),
  studentName: z.string().trim().min(1).max(80), studentPhone: phone, guardianPhone: phone.nullable(),
  month: z.string().regex(/^2027-(0[1-9]|1[0-2])$/), classLabel: z.string().trim().min(1).max(300),
  mode: z.enum(['online','offline']), source: z.enum(['onsite','web']), paid: z.boolean(),
  tuition: z.number().int().positive().max(2147483647).nullable(),
  managedLms: z.boolean().optional(),
  noticePhone: phone.nullish(), paidAmount: z.number().int().positive().nullish(), paidOn: z.iso.date().nullish(),
}).refine(e => (e.paidAmount == null) === (e.paidOn == null)).refine(e => e.source === 'onsite' || (e.paid && e.tuition !== null))

const metadata = z.object({
  spreadsheetId: z.string(),
  sheets: z.array(z.object({ properties: z.object({
    sheetId: gid, title: z.string(), hidden: z.boolean().optional(),
    gridProperties: z.object({ rowCount: z.number().int(), columnCount: z.number().int() }).optional(),
  }) })),
  namedRanges: z.array(z.object({ namedRangeId: z.string(), name: z.string(), range: z.object({
    sheetId: gid, startRowIndex: gid.optional(), endRowIndex: gid.optional(),
    startColumnIndex: gid.optional(), endColumnIndex: gid.optional(),
  }) })).optional(),
})
const row = z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).max(15)
const values = z.object({
  spreadsheetId: z.string(),
  valueRanges: z.array(z.object({ range: z.string(), values: z.array(row).min(1).max(source.capacity) })).min(2).max(3),
})
type Row = z.infer<typeof row>
type Marker = { namedRangeId: string; name: string; range: { sheetId: number } }
const monthTitle = (month: string) => month.slice(0, 4) + '년 ' + Number(month.slice(-2)) + '월'

// The known source can be unhidden temporarily by an editor. Do not read
// its contents or write while visible, and do not confuse it with a wrong ID.
export class RosterSourceVisible extends Error {}

async function request(api: SheetsApi, path: string, body?: unknown) {
  try {
    return await api.call(body ? 'POST' : 'GET', path, body)
  } catch {
    // Raw Google errors can contain the payload or account details.
    throw new Error(body ? 'REGULAR_ROSTER_WRITE_UNCONFIRMED' : 'REGULAR_ROSTER_READ_UNCONFIRMED')
  }
}

async function read(api: SheetsApi, target: RosterTarget, month: string, headersOnly = false) {
  const root = '/spreadsheets/' + target.spreadsheetId
  const fields = 'spreadsheetId,sheets(properties(sheetId,title,hidden,gridProperties(rowCount,columnCount)))' +
    (headersOnly ? '' : ',namedRanges(namedRangeId,name,range(sheetId,startRowIndex,endRowIndex,startColumnIndex,endColumnIndex))')
  const info = metadata.safeParse(await request(api, root + '?fields=' + fields))
  if (!info.success || info.data.spreadsheetId !== target.spreadsheetId) return null
  const ranges: string[] = []
  let monthWidth = 12
  for (const [id, title] of [[target.masterGid, masterTitle], [target.monthGid, monthTitle(month)]] as const) {
    const matches = info.data.sheets.filter(s => s.properties.sheetId === id || s.properties.title === title)
    const sheet = matches[0]?.properties
    const grid = sheet?.gridProperties
    // Never fit a large sheet into a truncated read that might hide a duplicate.
    if (matches.length !== 1 || sheet.sheetId !== id || sheet.title !== title || !grid ||
        grid.columnCount < 12 || grid.rowCount < 2 || grid.rowCount > maxRows) return null
    if (!headersOnly && id === target.monthGid) monthWidth = Math.min(15, grid.columnCount)
    const end = id === target.monthGid ? String.fromCharCode(64 + monthWidth) : 'L'
    ranges.push("'" + title + "'!A2:" + end + (headersOnly ? 2 : grid.rowCount))
  }
  const logs = info.data.sheets.filter(s => s.properties.sheetId === source.sheetId || s.properties.title === source.title)
  if (logs.length) {
    const sheet = logs[0].properties
    const grid = sheet.gridProperties
    if (logs.length !== 1 || sheet.sheetId !== source.sheetId || sheet.title !== source.title ||
        !grid || grid.columnCount !== source.header.length || grid.rowCount > source.capacity || grid.rowCount < 2) return null
    if (!sheet.hidden) {
      if (headersOnly) return null
      throw new RosterSourceVisible('REGULAR_ROSTER_SOURCE_VISIBLE')
    }
    if (!headersOnly) ranges.push("'" + source.title + "'!A1:J" + grid.rowCount)
  } else if (!headersOnly && info.data.namedRanges?.some(m => m.name.startsWith('regular_log_'))) {
    return null
  }
  const query = ranges.map(range => 'ranges=' + encodeURIComponent(range)).join('&')
  const result = values.safeParse(await request(api, root + '/values:batchGet?majorDimension=ROWS&valueRenderOption=UNFORMATTED_VALUE&' + query))
  if (!result.success || result.data.spreadsheetId !== target.spreadsheetId) return null
  const tabs = result.data.valueRanges
  if (tabs.length !== ranges.length || tabs.some((tab, i) => tab.range !== ranges[i])) return null
  if (tabs[2] && source.header.some((v, i) => tabs[2].values[0][i] !== v)) return null
  for (const [i, header] of [masterHeader, monthHeader].entries()) {
    if (tabs[i].range !== ranges[i] || (headersOnly && tabs[i].values.length !== 1) ||
        header.some((v, j) => tabs[i].values[0][j] !== v)) return null
  }
  return { master: tabs[0].values.slice(1), monthly: tabs[1].values.slice(1), markers: info.data.namedRanges ?? [],
    history: tabs[2]?.values.slice(1) ?? null, masterGid: target.masterGid,
    monthWidth, monthHeader: tabs[1].values[0], monthRange: ranges[1] }
}

// A readiness probe must work after the initial seven students have been imported.
// Never use januaryRoster here or request the student data rows.
export async function checkRosterHeaders(api: SheetsApi, target: RosterTarget, month: string) {
  if (!await read(api,target,month,true)) throw Error('ROSTER_LAYOUT_MISMATCH')
}

const student = 'INDEX($C:$C,ROW())'
const lookup = (col: number) => formula(`=IF(${key}="","",IF(COUNTIF('전체 학생 명단'!$A$3:$A,${key})<>1,"번호 대조",VLOOKUP(${key},'전체 학생 명단'!$A$3:$K,${col},FALSE)))`)
function masterFields(e: RosterEntry) {
  const evidence = e.source === 'web' ? '홈페이지 결제' : e.paid ? '별도 수납' : '명단 확인'
  return [e.studentKey,e.studentName,e.studentPhone,e.guardianPhone,monthTitle(e.month),evidence]
}
function newStudent(e: RosterEntry, legacy = false) {
  const tracked=e.managedLms ? '관리자 화면 참조' : '미확인'
  return [
    ...(legacy ? masterFields(e).map(literal) : [literal(e.studentKey), projected(e,0), projected(e,1),
      projected(e,2), literal(monthTitle(e.month)), projected(e,3)]),
    ...[tracked,null,tracked,tracked].map(literal),
    formula(`=IF(${key}="","",IF(REGEXMATCH(REGEXREPLACE(TO_TEXT(${student}),"[- .]",""),"^010[0-9]{8}$"),"입력됨","번호 필요"))`),
    literal(null),
  ]
}
function monthFields(e: RosterEntry) {
  return [e.mode === 'online' ? '온라인' : '현강', e.classLabel, e.tuition,
    e.source === 'web' ? '발송 완료' : '홈페이지 청구 없음', e.paid ? '확인' : '미확인']
}
function newMonth(e: RosterEntry, legacy = false) {
  return [literal(e.studentKey), lookup(2), ...monthFields(e).slice(0,4).map(literal),
    legacy ? literal(monthFields(e)[4]) : projected(e,4),
    literal(e.managedLms ? '관리자 화면 참조' : '미등록'), lookup(9), lookup(10), lookup(11), literal(null),
    ...(legacy ? details(e).map(literal) : [projected(e,5), projected(e,6), projected(e,7)])]
}

// The ID binds a registration. The unique name also fences a second registration
// of the same student/month. Header anchors survive sorting and removal of data rows.
function markers(t: RosterTarget, e: RosterEntry) {
  const keyPart = e.studentKey.replace('-', '_')
  const masterId = 'regular_student_' + keyPart
  return {
    master: { namedRangeId: masterId, name: masterId, range: { sheetId: t.masterGid } },
    // Use the same unique name to fence concurrent automated and staff
    // projections. The ID distinguishes a read-only, staff-maintained row.
    staff: { namedRangeId: 'regular_staff_' + keyPart, name: masterId, range: { sheetId: t.masterGid } },
    month: { namedRangeId: 'regular_registration_' + e.id.replace(/-/g, '').toLowerCase(),
      name: 'regular_' + e.month.replace('-', '') + '_' + keyPart, range: { sheetId: t.monthGid } },
  }
}
function markerState(list: Marker[], expected: Marker) {
  const hits = list.filter(m => m.namedRangeId === expected.namedRangeId || m.name.toLowerCase() === expected.name.toLowerCase())
  if (!hits.length) return 'absent'
  const { namedRangeId, name, range } = hits[0]
  return hits.length === 1 && namedRangeId === expected.namedRangeId && name === expected.name &&
    range.sheetId === expected.range.sheetId ? 'present' : 'conflict'
}
function masterKind(list: Marker[], gate: ReturnType<typeof markers>) {
  const hits = list.filter(m => m.name.toLowerCase() === gate.master.name.toLowerCase() ||
    m.namedRangeId === gate.master.namedRangeId || m.namedRangeId === gate.staff.namedRangeId)
  if (!hits.length) return 'absent'
  if (hits.length === 1) {
    if (markerState(hits, gate.master) === 'present') return 'master'
    if (markerState(hits, gate.staff) === 'present') return 'staff'
  }
  return 'conflict'
}
function anchor(marker: Marker) {
  return { addNamedRange: { namedRange: { ...marker, range: { ...marker.range,
    startRowIndex: 1, endRowIndex: 2, startColumnIndex: 0, endColumnIndex: 1 } } } }
}
function append(marker: Marker, cells: unknown[]) {
  return [
    anchor(marker),
    { appendCells: { sheetId: marker.range.sheetId, rows: [{ values: cells }], fields: 'userEnteredValue' } },
  ]
}
const clean = (value: Row[number]) => String(value ?? '').trim().normalize('NFC').replace(/\s+/g, ' ')
const mobile = (value: Row[number]) => clean(value).replace(/[ .()-]/g, '').replace(/^\+?8210/, '010').replace(/^10(?=\d{8}$)/, '010')
// UNFORMATTED_VALUE returns a Sheets date as days since 1899-12-30. Compare
// calendar boundaries directly so fractional days cannot round into another month.
function matchesRosterMonth(value: Row[number], month: string) {
  if (typeof value !== 'number') return typeof value === 'string' && clean(value) === monthTitle(month)
  const [year, monthNumber] = month.split('-').map(Number)
  const start = (index: number) => (Date.UTC(year, index, 1) - Date.UTC(1899, 11, 30)) / 86400000
  return value >= start(monthNumber - 1) && value < start(monthNumber)
}

function matchingPerson(person: Row, e: RosterEntry) {
  return person[0] === e.studentKey && clean(person[1]) === clean(e.studentName) &&
    matchesRosterMonth(person[4], e.month) && mobile(person[2]) === e.studentPhone &&
    (!e.guardianPhone || mobile(person[3]) === e.guardianPhone)
}

function staffMatches(person: Row, e: RosterEntry, old?: RosterEntry) {
  // A guardian known only to the school remains on the staff row. If a
  // managed guardian was removed, require the same correction in the row.
  return matchingPerson(person,e) && (!old?.guardianPhone || e.guardianPhone || !mobile(person[3])) &&
    (!clean(person[5]) || clean(person[5]) === masterFields(e)[5]) &&
    !person.slice(0,6).some(v => typeof v === 'boolean')
}

// Seed only the seven January identities. No card responses, addresses or financial claims.
export async function januaryRoster(api:SheetsApi, target:RosterTarget) {
  if (!targetSchema.safeParse(target).success) throw new Error('INVALID_INITIAL_ROSTER')
  const data=await read(api,target,'2027-01')
  if(!data)throw new Error('INVALID_INITIAL_ROSTER')
  const master=data.master.filter(r=>r.some(x=>clean(x)))
  const monthly=data.monthly.filter(r=>r.some(x=>clean(x)))
  if(master.length!==7||monthly.length!==7)throw new Error('INVALID_INITIAL_ROSTER')
  const contacts=new Set<string>()
  return Array.from({length:7},(_,i)=>{
    const studentKey='R27-00'+(i+1)
    const person=master.find(r=>r[0]===studentKey)
    const registered=monthly.find(r=>r[0]===studentKey)
    if(!person||!registered||!clean(person[1])||clean(registered[1])!==clean(person[1])||
      clean(person[1]).length>80||!matchesRosterMonth(person[4],'2027-01'))throw new Error('INVALID_INITIAL_ROSTER')
    const studentPhone=mobile(person[2])||null, guardianPhone=mobile(person[3])||null
    if(!studentPhone&&!guardianPhone)throw new Error('INVALID_INITIAL_ROSTER')
    for(const n of new Set([studentPhone,guardianPhone])) {
      if(!n)continue
      if(!phone.safeParse(n).success||contacts.has(n))throw new Error('INVALID_INITIAL_ROSTER')
      contacts.add(n)
    }
    return {studentKey,name:clean(person[1]),studentPhone,guardianPhone}
  })
}
type Snapshot = Awaited<ReturnType<typeof read>>
function conflicts(rows: Row[], person: Row | undefined, e: RosterEntry) {
  const contacts = new Set([e.studentPhone, e.guardianPhone, person && mobile(person[3])].filter(Boolean))
  return rows.some(r => r !== person && (contacts.has(mobile(r[2])) || contacts.has(mobile(r[3])) ||
    (!mobile(r[2]) && clean(r[1]).replace(/ /g, '') === clean(e.studentName).replace(/ /g, ''))))
}
const sameValues = (values: (string | number | null)[], r: Row, start: number) =>
  values.every((v, i) => (r[start + i] ?? '') === (v ?? ''))

function versions(data: NonNullable<Snapshot>, e: RosterEntry) {
  const rows = (data.history ?? []).filter(r => r[0] === e.studentKey)
  const prefix = 'regular_log_' + e.studentKey.replace('-', '_') + '_'
  const markerList = data.markers.filter(m => m.name.startsWith(prefix) || m.namedRangeId.startsWith(prefix))
  const keyed = new Map(rows.map(r => [r[1],r]))
  if (rows.length !== markerList.length || keyed.size !== rows.length) return null
  for (let i = 1; i <= rows.length; i++) {
    const name = prefix + i
    const range = markerList.find(m => m.name === name)?.range
    if (!keyed.has(e.studentKey + '#' + i) ||
        range?.startRowIndex !== 1 || range.endRowIndex !== 2 ||
        (range.startColumnIndex ?? 0) !== 0 || range.endColumnIndex !== 1 ||
        markerState(markerList, { name, namedRangeId: name, range: { sheetId: data.masterGid } }) !== 'present') return null
  }
  return { count: rows.length, current: keyed.get(e.studentKey + '#' + rows.length) }
}

const headersReady = (data: NonNullable<Snapshot>) => sameValues(detailHeadings, data.monthHeader, 12)

// A batch is atomic, but M:O can render a little later than its source.
// Retry reads only if the revision already exists and only expected non-empty
// outputs are blank. A different amount must go through conflict handling.
function awaitingDetails(data: Snapshot, e: RosterEntry) {
  if (!data || !headersReady(data)) return false
  const current = versions(data,e)?.current
  if (!current || !sameValues(sourceValues(e),current,2)) return false
  const rows = data.monthly.filter(r => clean(r[0]).toUpperCase() === e.studentKey)
  const m = rows[0]
  if (rows.length !== 1 || m[0] !== e.studentKey || !sameValues(monthFields(e),m,2)) return false
  const expected = details(e)
  return !sameValues(expected,m,12) &&
    expected.every((value,i) => (m[12+i] ?? '') === '' || m[12+i] === value)
}

// Only the header can ever require a fixed cell address. If M:O exist, inspect
// their raw inputs, including formulas rendering as empty, before taking them.
async function installHeadings(api: SheetsApi, t: RosterTarget, data: NonNullable<Snapshot>) {
  if (headersReady(data)) return []
  const sheetId = t.monthGid
  if (data.monthWidth > 12) {
    const fields = 'spreadsheetId,sheets(properties(sheetId,title),data(startRow,startColumn,rowData(values(userEnteredValue))))'
    const grid = gridRead.safeParse(await request(api, '/spreadsheets/' + t.spreadsheetId +
      '?fields=' + fields + '&ranges=' + encodeURIComponent(data.monthRange)))
    const tab = grid.success && grid.data.sheets[0]
    if (!tab || !grid.success || grid.data.spreadsheetId !== t.spreadsheetId || grid.data.sheets.length !== 1 ||
        tab.properties.sheetId !== sheetId || tab.data[0].startRow !== 1 || tab.data[0].startColumn ||
        tab.data[0].rowData[0].values?.[0]?.userEnteredValue?.stringValue !== '관리번호' ||
        tab.data[0].rowData.some(row => row.values?.slice(12).some(c => c.userEnteredValue))) return null
  }
  return [
    ...(data.monthWidth < 15 ? [{ appendDimension: { sheetId, dimension: 'COLUMNS', length: 15 - data.monthWidth } }] : []),
    { updateCells: { start: { sheetId, rowIndex: 1, columnIndex: 12 }, fields: 'userEnteredValue',
      rows: [{ values: detailHeadings.map(literal) }] } },
  ]
}

async function decide(api: SheetsApi, data: Snapshot, t: RosterTarget, e: RosterEntry) {
  if (!data) return 'review'
  const version = versions(data,e)
  if (!version) return 'review'
  const gate = markers(t, e)
  const masterState = masterKind(data.markers, gate)
  const monthState = markerState(data.markers, gate.month)
  if (masterState === 'conflict' || monthState === 'conflict') return 'review'
  const matches = (r: Row) => clean(r[0]).toUpperCase() === e.studentKey
  const people = data.master.filter(matches)
  const months = data.monthly.filter(matches)
  if (people.length > 1 || months.length > 1) return 'review'
  const person = people[0]
  if (person) {
    const matchesEntry = masterState === 'master' ? matchingPerson(person,e) : staffMatches(person,e)
    if (!matchesEntry) return 'review'
  }
  if (conflicts(data.master,person,e)) return 'review'
  // Rows maintained by staff, partial results, or a moved/deleted projection
  // are never "repaired" by replacing data or appending to fill a gap.
  if (masterState !== 'absent' && (!person || monthState !== 'present')) return 'review'
  if (months.length || monthState === 'present') {
    const m = months[0]
    if (!person || !m || monthState !== 'present' || m[0] !== e.studentKey || clean(m[1]) !== clean(e.studentName) ||
        !sameValues(monthFields(e),m,2) || !sameValues(details(e),m,12) ||
        ((version.current || e.noticePhone) && !headersReady(data)) ||
        (version.current && !sameValues(sourceValues(e),version.current,2))) return 'review'
    return 'synced'
  }
  if (data.monthly.length >= maxRows - 2 || !person && data.master.length >= maxRows - 2) return 'review'
  if (version.current || (data.history?.length ?? 0) >= source.capacity - 1) return 'review'
  const headings = await installHeadings(api,t,data)
  if (!headings) return 'review'
  if (person && !await originalCells(api,t,e,data.master.indexOf(person)+2,null,false,person)) return 'review'
  return [...headings, ...appendVersion(e,1,!data.history,t.masterGid),
    ...(person ? [anchor(gate.staff)] : append(gate.master, newStudent(e))), ...append(gate.month, newMonth(e))]
}

const gridRead = z.object({
  spreadsheetId:z.string(),
  sheets:z.array(z.object({
    properties:z.object({sheetId:gid,title:z.string()}),
    data:z.array(z.object({
      startRow:gid,startColumn:gid.optional(),
      rowData:z.array(z.object({values:z.array(z.object({
        userEnteredValue:z.record(z.string(),z.unknown()).optional(),
      })).optional()})).min(1).max(maxRows),
    })).length(1),
  })).min(1).max(2),
})

// Re-read the actual inputs, not just rendered values, immediately before an edit.
// A manual formula may have the right result, but it must never be overwritten.
async function originalCells(api:SheetsApi,t:RosterTarget,e:RosterEntry,masterRow:number,monthRow:number|null,legacy:boolean,
  staff?:Row) {
  const masterCells = staff ? Array.from({length:6},(_,i)=>{
    const value=staff[i]
    return literal(value==='' || value==null || typeof value==='boolean' ? null : value)
  }) : newStudent(e,legacy).slice(0,6)
  const rows = [
    {sheet:t.masterGid,title:masterTitle,index:masterRow,end:'F',cells:masterCells},
    ...(monthRow===null ? [] : [
      {sheet:t.monthGid,title:monthTitle(e.month),index:monthRow,end:legacy&&!e.noticePhone?'G':'O',cells:newMonth(e,legacy)},
    ]),
  ]
  const query=rows.map(r=> 'ranges='+encodeURIComponent(`'${r.title}'!A${r.index+1}:${r.end}${r.index+1}`)).join('&')
  const fields='spreadsheetId,sheets(properties(sheetId,title),data(startRow,startColumn,rowData(values(userEnteredValue))))'
  const result=gridRead.safeParse(await request(api,'/spreadsheets/'+t.spreadsheetId+'?fields='+fields+'&'+query))
  if(!result.success||result.data.spreadsheetId!==t.spreadsheetId)return false
  return rows.every(row=>{
    const tab=result.data.sheets.find(s=>s.properties.sheetId===row.sheet&&s.properties.title===row.title)
    const grid=tab?.data[0]
    if(!grid||grid.startRow!==row.index||(grid.startColumn??0)!==0)return false
    if(grid.rowData.length!==1 || !grid.rowData[0].values)return false
    const cells=grid.rowData[0].values
    return row.cells.every((expected,i)=>{
      if(i>=7 && i<12)return true // Staff notes and unrelated status columns.
      const value=cells[i]?.userEnteredValue
      if(!('userEnteredValue' in expected)||!expected.userEnteredValue)return value===undefined
      const [key,raw]=Object.entries(expected.userEnteredValue)[0]
      return value?.[key]===raw
    })
  })
}

// Locate each row independently by key. Staff-maintained master values
// must already agree with the correction. Only append to the hidden history.
async function editPlan(api:SheetsApi,data:Snapshot,t:RosterTarget,old:RosterEntry,next:RosterEntry) {
  if(!data || old.id!==next.id || old.studentKey!==next.studentKey || old.month!==next.month ||
    old.mode!==next.mode || old.source!==next.source || old.classLabel!==next.classLabel ||
    old.tuition!==next.tuition)return 'review'
  const gate=markers(t,next)
  const kind=masterKind(data.markers,gate)
  if(kind==='conflict')return 'review'
  for(const marker of kind==='absent' ? [gate.month] : [gate[kind],gate.month]){
    if(markerState(data.markers,marker)!=='present')return 'review'
    const range=data.markers.find(m=>m.namedRangeId===marker.namedRangeId)?.range
    if(!range||range.startRowIndex!==1||range.endRowIndex!==2||
      (range.startColumnIndex??0)!==0||range.endColumnIndex!==1)return 'review'
  }
  const matches=(r:Row)=>clean(r[0]).toUpperCase()===next.studentKey
  const people=data.master.filter(matches), months=data.monthly.filter(matches)
  if(people.length!==1||months.length!==1)return 'review'
  const person=people[0], m=months[0]
  if(person[0]!==next.studentKey||m[0]!==next.studentKey||
    conflicts(data.master,person,old)||conflicts(data.master,person,next))return 'review'
  const version=versions(data,next)
  if(!version||((version.current || next.noticePhone) && !headersReady(data)))return 'review'
  const masterRow=data.master.indexOf(person)+2, monthRow=data.monthly.indexOf(m)+2
  const staff=kind!=='master'
  // Older registrations with a pre-entered master row have only a month
  // marker. Bind these on the next verified correction, never by name alone.
  if(staff && (!version.current || !staffMatches(person,next,old)))return 'review'
  // Atomic batch writes leave either the complete old projection or the complete
  // new one. Do not repair mixed snapshots, or append a missing row on retry.
  const same=(e:RosterEntry)=>(staff || sameValues(masterFields(e),person,0)) &&
    sameValues(monthFields(e),m,2) && sameValues(details(e),m,12)
  const reflectsNext=same(next)
  if(!reflectsNext&&!same(old))return 'review'
  // A staff member may already have reconciled the master. A matching
  // displayed monthly row alone does not prove the history was advanced.
  const done=reflectsNext && (!staff || version.current && sameValues(sourceValues(next),version.current,2))
  const current=done?next:old
  // Legacy literals remain read-only. They can only be acknowledged once an
  // operator has reconciled both rows manually and all original inputs match.
  if(!version.current && !done)return 'review'
  if(!await originalCells(api,t,current,masterRow,monthRow,!version.current,staff ? person : undefined))return 'review'
  if(version.current && !sameValues(sourceValues(current),version.current,2)) {
    if(sameValues(sourceValues(next),version.current,2))throw Error('REGULAR_ROSTER_READ_UNCONFIRMED')
    return 'review'
  }
  if(staff ? clean(m[1])!==clean(next.studentName) : m[1]!==current.studentName){
    // Recalculation of the verified lookup can lag behind B on the master tab.
    // Keep the old snapshot and retry the read without repeating the write.
    if(done && old.studentName!==next.studentName && m[1]===old.studentName)
      throw Error('REGULAR_ROSTER_READ_UNCONFIRMED')
    return 'review'
  }
  const bind=kind==='absent'?[anchor(gate.staff)]:[]
  if(done)return bind.length?bind:'synced'
  if(!data.history || data.history.length>=source.capacity-1)return 'review'
  return [...bind, ...appendVersion(next,version.count+1,false,t.masterGid)]
}

/** For a confirmed registration only. The caller controls credentials, the private file and DB key allocation. */
export async function publishRoster(api: SheetsApi, target: RosterTarget, entry: RosterEntry,
  previous: RosterEntry | null = null, beforeWrite?: () => Promise<void>): Promise<'synced' | 'review'> {
  const conf = targetSchema.safeParse(target)
  const parsed = entrySchema.safeParse(entry)
  const prior = entrySchema.nullable().safeParse(previous)
  if (!conf.success || !parsed.success || !prior.success) return 'review'
  const t = conf.data, e = parsed.data
  const inspect = async () => {
    let data = await read(api,t,e.month)
    const pending = awaitingDetails(data,e) ? e
      : prior.data && awaitingDetails(data,prior.data) ? prior.data : null
    if (pending) {
      for (const delay of [1500, 3000]) {
        await pause(delay)
        data = await read(api,t,e.month)
        if (!awaitingDetails(data,pending)) break
      }
      // A stale or missing revision on the second read must never turn a
      // previously observed write into a fresh append.
      const latest = data && versions(data,e)?.current
      if (!latest || !sameValues(sourceValues(pending),latest,2)) return 'review'
    }
    return prior.data ? editPlan(api,data,t,prior.data,e) : decide(api,data,t,e)
  }
  const plan = await inspect()
  if (typeof plan === 'string') return plan
  await beforeWrite?.()
  const result = await request(api, '/spreadsheets/' + t.spreadsheetId + ':batchUpdate', { requests: plan })
  if (result.spreadsheetId !== t.spreadsheetId || !Array.isArray(result.replies) || result.replies.length !== plan.length) {
    throw new Error('REGULAR_ROSTER_WRITE_UNCONFIRMED')
  }
  return await inspect() === 'synced' ? 'synced' : 'review'
}

import { z } from 'zod'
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
}).refine(e => e.source === 'onsite' || (e.paid && e.tuition !== null))

const metadata = z.object({
  spreadsheetId: z.string(),
  sheets: z.array(z.object({ properties: z.object({
    sheetId: gid, title: z.string(),
    gridProperties: z.object({ rowCount: z.number().int(), columnCount: z.number().int() }).optional(),
  }) })),
  namedRanges: z.array(z.object({ namedRangeId: z.string(), name: z.string(), range: z.object({
    sheetId: gid, startRowIndex: gid.optional(), endRowIndex: gid.optional(),
    startColumnIndex: gid.optional(), endColumnIndex: gid.optional(),
  }) })).optional(),
})
const row = z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).max(12)
const values = z.object({
  spreadsheetId: z.string(),
  valueRanges: z.array(z.object({ range: z.string(), values: z.array(row).min(1).max(maxRows) })).length(2),
})
type Row = z.infer<typeof row>
type Marker = { namedRangeId: string; name: string; range: { sheetId: number } }
const monthTitle = (month: string) => month.slice(0, 4) + '년 ' + Number(month.slice(-2)) + '월'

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
  const fields = 'spreadsheetId,sheets(properties(sheetId,title,gridProperties(rowCount,columnCount)))' +
    (headersOnly ? '' : ',namedRanges(namedRangeId,name,range(sheetId,startRowIndex,endRowIndex,startColumnIndex,endColumnIndex))')
  const info = metadata.safeParse(await request(api, root + '?fields=' + fields))
  if (!info.success || info.data.spreadsheetId !== target.spreadsheetId) return null
  const ranges: string[] = []
  for (const [id, title] of [[target.masterGid, masterTitle], [target.monthGid, monthTitle(month)]] as const) {
    const matches = info.data.sheets.filter(s => s.properties.sheetId === id || s.properties.title === title)
    const sheet = matches[0]?.properties
    const grid = sheet?.gridProperties
    // Never fit a large sheet into a truncated read that might hide a duplicate.
    if (matches.length !== 1 || sheet.sheetId !== id || sheet.title !== title || !grid ||
        grid.columnCount < 12 || grid.rowCount < 2 || grid.rowCount > maxRows) return null
    ranges.push("'" + title + "'!A2:L" + (headersOnly ? 2 : grid.rowCount))
  }
  const query = ranges.map(range => 'ranges=' + encodeURIComponent(range)).join('&')
  const result = values.safeParse(await request(api, root + '/values:batchGet?majorDimension=ROWS&valueRenderOption=UNFORMATTED_VALUE&' + query))
  if (!result.success || result.data.spreadsheetId !== target.spreadsheetId) return null
  const tabs = result.data.valueRanges
  for (const [i, header] of [masterHeader, monthHeader].entries()) {
    if (tabs[i].range !== ranges[i] || (headersOnly && tabs[i].values.length !== 1) ||
        header.some((v, j) => tabs[i].values[0][j] !== v)) return null
  }
  return { master: tabs[0].values.slice(1), monthly: tabs[1].values.slice(1), markers: info.data.namedRanges ?? [] }
}

// A readiness probe must work after the initial seven students have been imported.
// Never use januaryRoster here or request the student data rows.
export async function checkRosterHeaders(api: SheetsApi, target: RosterTarget, month: string) {
  if (!await read(api,target,month,true)) throw Error('ROSTER_LAYOUT_MISMATCH')
}

const literal = (v: string | number | null) => v === null ? {} :
  { userEnteredValue: typeof v === 'string' ? { stringValue: v } : { numberValue: v } }
const formula = (formulaValue: string) => ({ userEnteredValue: { formulaValue } })
// The row number is assigned by Sheets on append. Never derive it from a stale row count.
const key = 'INDEX($A:$A,ROW())'
const student = 'INDEX($C:$C,ROW())'
const lookup = (col: number) => formula(`=IF(${key}="","",IF(COUNTIF('전체 학생 명단'!$A$3:$A,${key})<>1,"번호 대조",VLOOKUP(${key},'전체 학생 명단'!$A$3:$K,${col},FALSE)))`)
function masterFields(e: RosterEntry) {
  const evidence = e.source === 'web' ? '홈페이지 결제' : e.paid ? '별도 수납' : '명단 확인'
  return [e.studentKey,e.studentName,e.studentPhone,e.guardianPhone,monthTitle(e.month),evidence]
}
function newStudent(e: RosterEntry) {
  const tracked=e.managedLms ? '관리자 화면 참조' : '미확인'
  return [
    ...[...masterFields(e),tracked,null,tracked,tracked].map(literal),
    formula(`=IF(${key}="","",IF(REGEXMATCH(REGEXREPLACE(TO_TEXT(${student}),"[- .]",""),"^010[0-9]{8}$"),"입력됨","번호 필요"))`),
    literal(null),
  ]
}
function monthFields(e: RosterEntry) {
  return [e.mode === 'online' ? '온라인' : '현강', e.classLabel, e.tuition,
    e.source === 'web' ? '발송 완료' : '홈페이지 청구 없음', e.paid ? '확인' : '미확인']
}
function newMonth(e: RosterEntry) {
  return [literal(e.studentKey), lookup(2), ...monthFields(e).map(literal),
    literal(e.managedLms ? '관리자 화면 참조' : '미등록'), lookup(9), lookup(10), lookup(11), literal(null)]
}

// The ID binds a registration. The unique name also fences a second registration
// of the same student/month. Header anchors survive sorting and removal of data rows.
function markers(t: RosterTarget, e: RosterEntry) {
  const keyPart = e.studentKey.replace('-', '_')
  const masterId = 'regular_student_' + keyPart
  return {
    master: { namedRangeId: masterId, name: masterId, range: { sheetId: t.masterGid } },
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
function append(marker: Marker, cells: unknown[]) {
  return [
    { addNamedRange: { namedRange: { ...marker, range: { ...marker.range,
      startRowIndex: 1, endRowIndex: 2, startColumnIndex: 0, endColumnIndex: 1 } } } },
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
function decide(data: Snapshot, t: RosterTarget, e: RosterEntry) {
  if (!data) return 'review'
  const gate = markers(t, e)
  const masterState = markerState(data.markers, gate.master)
  const monthState = markerState(data.markers, gate.month)
  if (masterState === 'conflict' || monthState === 'conflict') return 'review'
  const matches = (r: Row) => clean(r[0]).toUpperCase() === e.studentKey
  const people = data.master.filter(matches)
  const months = data.monthly.filter(matches)
  if (people.length > 1 || months.length > 1) return 'review'
  const person = people[0]
  if (person && (person[0] !== e.studentKey || clean(person[1]) !== clean(e.studentName) ||
      !matchesRosterMonth(person[4], e.month) ||
      mobile(person[2]) !== e.studentPhone || (e.guardianPhone && mobile(person[3]) !== e.guardianPhone))) return 'review'
  if (conflicts(data.master,person,e)) return 'review'
  // Rows maintained by staff, partial results, or a moved/deleted projection
  // are never "repaired" by replacing data or appending to fill a gap.
  if (masterState === 'present' && (!person || monthState !== 'present')) return 'review'
  if (months.length || monthState === 'present') {
    const m = months[0]
    if (!person || !m || monthState !== 'present' || m[0] !== e.studentKey || clean(m[1]) !== clean(e.studentName) ||
        monthFields(e).some((value, i) => (m[i + 2] ?? '') !== (value ?? ''))) return 'review'
    return 'synced'
  }
  if (data.monthly.length >= maxRows - 2 || !person && data.master.length >= maxRows - 2) return 'review'
  return [...(person ? [] : append(gate.master, newStudent(e))), ...append(gate.month, newMonth(e))]
}

const gridRead = z.object({
  spreadsheetId:z.string(),
  sheets:z.array(z.object({
    properties:z.object({sheetId:gid,title:z.string()}),
    data:z.array(z.object({
      startRow:gid,startColumn:gid.optional(),
      rowData:z.array(z.object({values:z.array(z.object({
        userEnteredValue:z.record(z.string(),z.unknown()).optional(),
      }))})).length(1),
    })).length(1),
  })).length(2),
})

// Re-read the actual inputs, not just rendered values, immediately before an edit.
// A manual formula may have the right result, but it must never be overwritten.
async function originalCells(api:SheetsApi,t:RosterTarget,e:RosterEntry,masterRow:number,monthRow:number) {
  const rows = [
    {sheet:t.masterGid,title:masterTitle,index:masterRow,end:'F',cells:newStudent(e).slice(0,6)},
    {sheet:t.monthGid,title:monthTitle(e.month),index:monthRow,end:'G',cells:newMonth(e).slice(0,7)},
  ]
  const query=rows.map(r=> 'ranges='+encodeURIComponent(`'${r.title}'!A${r.index+1}:${r.end}${r.index+1}`)).join('&')
  const fields='spreadsheetId,sheets(properties(sheetId,title),data(startRow,startColumn,rowData(values(userEnteredValue))))'
  const result=gridRead.safeParse(await request(api,'/spreadsheets/'+t.spreadsheetId+'?fields='+fields+'&'+query))
  if(!result.success||result.data.spreadsheetId!==t.spreadsheetId)return false
  return rows.every(row=>{
    const tab=result.data.sheets.find(s=>s.properties.sheetId===row.sheet&&s.properties.title===row.title)
    const grid=tab?.data[0]
    if(!grid||grid.startRow!==row.index||(grid.startColumn??0)!==0)return false
    const cells=grid.rowData[0].values
    return row.cells.every((expected,i)=>{
      const value=cells[i]?.userEnteredValue
      if(!('userEnteredValue' in expected)||!expected.userEnteredValue)return value===undefined
      const [key,raw]=Object.entries(expected.userEnteredValue)[0]
      return value?.[key]===raw
    })
  })
}

// Only an acknowledged, machine-created row pair may be edited. Locate each
// independently by key because staff may have sorted the two tabs differently.
async function editPlan(api:SheetsApi,data:Snapshot,t:RosterTarget,old:RosterEntry,next:RosterEntry) {
  if(!data || old.id!==next.id || old.studentKey!==next.studentKey || old.month!==next.month ||
    old.mode!==next.mode || old.source!==next.source || old.classLabel!==next.classLabel ||
    old.tuition!==next.tuition)return 'review'
  for(const marker of Object.values(markers(t,next))){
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
  const masterRow=data.master.indexOf(person)+2, monthRow=data.monthly.indexOf(m)+2
  // Atomic batch writes leave either the complete old projection or the complete
  // new one. Do not repair mixed snapshots, or append a missing row on retry.
  const same=(e:RosterEntry)=>masterFields(e).every((v,i)=>(person[i]??'')===(v??'')) &&
    monthFields(e).every((v,i)=>(m[i+2]??'')===(v??''))
  const done=same(next)
  if(!done&&!same(old))return 'review'
  const current=done?next:old
  if(!await originalCells(api,t,current,masterRow,monthRow))return 'review'
  if(m[1]!==current.studentName){
    // Recalculation of the verified lookup can lag behind B on the master tab.
    // Keep the old snapshot and retry the read without repeating the write.
    if(done && old.studentName!==next.studentName && m[1]===old.studentName)
      throw Error('REGULAR_ROSTER_READ_UNCONFIRMED')
    return 'review'
  }
  if(done)return 'synced'
  const cell=(sheetId:number,rowIndex:number,columnIndex:number,value:string|null)=>({
    updateCells:{start:{sheetId,rowIndex,columnIndex},rows:[{values:[literal(value)]}],fields:'userEnteredValue'},
  })
  const before=masterFields(old), after=masterFields(next)
  const plan=[1,2,3,5].filter(i=>before[i]!==after[i]).map(i=>cell(t.masterGid,masterRow,i,after[i]))
  if(old.paid!==next.paid)plan.push(cell(t.monthGid,monthRow,6,next.paid?'확인':'미확인'))
  return plan
}

/** For a confirmed registration only. The caller controls credentials, the private file and DB key allocation. */
export async function publishRoster(api: SheetsApi, target: RosterTarget, entry: RosterEntry,
  previous: RosterEntry | null = null): Promise<'synced' | 'review'> {
  const conf = targetSchema.safeParse(target)
  const parsed = entrySchema.safeParse(entry)
  const prior = entrySchema.nullable().safeParse(previous)
  if (!conf.success || !parsed.success || !prior.success) return 'review'
  const t = conf.data, e = parsed.data
  const inspect = async () => {
    const data = await read(api,t,e.month)
    return prior.data ? editPlan(api,data,t,prior.data,e) : decide(data,t,e)
  }
  const plan = await inspect()
  if (typeof plan === 'string') return plan
  const result = await request(api, '/spreadsheets/' + t.spreadsheetId + ':batchUpdate', { requests: plan })
  if (result.spreadsheetId !== t.spreadsheetId || !Array.isArray(result.replies) || result.replies.length !== plan.length) {
    throw new Error('REGULAR_ROSTER_WRITE_UNCONFIRMED')
  }
  return await inspect() === 'synced' ? 'synced' : 'review'
}

import { z } from 'zod'
import type { SheetsApi } from '../daechion/sheets-publisher'
import {operonId} from './public'

export type CardStudent = {
  productId?: string
  studentKey: string
  name: string
  studentPhone: string
  guardianPhone: string | null
  classId: string
  mode: 'online' | 'offline'
  classLabel: string
}
export type CardResult = {
  status: 'missing' | 'review' | 'submitted'
  shipping: 'pickup' | 'pending' | 'incomplete' | 'provided'
  reason: 'identity' | 'duplicate' | 'class' | 'invalid' | null
}

const instant = z.iso.datetime({ offset: true })
const gid = z.number().int().min(0).max(2_147_483_647)
const maxRows = 10_000
const maxColumns = 512
const label = z.string().max(1000).refine(s => s.trim().length > 0)
const normalized = (value: unknown) => typeof value === 'string'
  ? value.trim().normalize('NFC').replace(/\s+/gu, ' ') : ''
const reference = z.union([label, z.strictObject({
  title: label, column: z.number().int().positive().max(maxColumns),
})])
const headersSchema = z.strictObject({
  timestamp: reference, name: reference, studentPhone: reference, guardianPhone: reference,
  class: reference, address: z.strictObject({
    name: reference, postalCode: reference, street: reference, detail: reference, studentPhone: reference,
  }).nullable(),
})
type Header = z.output<typeof reference>
const titleOf = (header: Header) => typeof header === 'string' ? header : header.title
function references(headers: z.output<typeof headersSchema>): Header[] {
  const { address, ...firstPage } = headers
  return [...Object.values(firstPage), ...Object.values(address ?? {})]
}
const settings = z.strictObject({
  spreadsheetId: z.string().regex(/^[\w-]{20,200}$/),
  sheetId: gid,
  title: z.string().max(100).regex(/^[^\p{Cc}]+$/u).pipe(label),
  startsAt: instant.refine(s => Number.isFinite(Date.parse(s))),
  // A source with preserved history must not look like a healthy empty sheet.
  requirePriorResponse: z.boolean().optional(),
  headers: headersSchema,
  classAnswers: z.record(z.string().regex(/^\S{1,100}$/u), z.array(label).min(1).max(100)),
  campusAnswers: z.record(label, z.array(label).min(1).max(30)).optional(),
}).refine(config => {
  const { studentPhone, address } = config.headers
  const headers = references(config.headers)
  const columns = headers.flatMap(h => typeof h === 'string' ? [] : [h.column])
  const repeatsPhone = address && titleOf(studentPhone) === titleOf(address.studentPhone)
  if (repeatsPhone && (typeof studentPhone === 'string' || typeof address.studentPhone === 'string' ||
    studentPhone.column >= address.studentPhone.column)) return false
  return new Set(columns).size === columns.length && Object.keys(config.classAnswers).length > 0 &&
    new Set(headers.map(h => normalized(titleOf(h)))).size === headers.length - (repeatsPhone ? 1 : 0)
})
export type CardConfig = z.output<typeof settings>

export function cardConfig(raw: unknown): CardConfig {
  const result = settings.safeParse(raw)
  if (!result.success) throw new Error('INVALID_CARD_CONFIG')
  return result.data
}

const grid = z.object({
  spreadsheetId: z.string(),
  properties: z.object({ timeZone: z.literal('Asia/Seoul') }),
  sheets: z.array(z.object({
    properties: z.object({
      sheetId: gid, title: z.string(), sheetType: z.literal('GRID'),
      gridProperties: z.object({
        rowCount: z.number().int().positive().max(maxRows),
        columnCount: z.number().int().positive().max(maxColumns),
      }),
    }),
    data: z.array(z.object({
      startRow: z.number().int().default(0),
      startColumn: z.number().int().default(0),
      rowData: z.array(z.object({
        values: z.array(z.object({
          userEnteredValue: z.union([
            z.strictObject({ stringValue: z.string() }),
            z.strictObject({ numberValue: z.number() }),
            // Validate shape here and accept only literals when reading the
            // current intake. Old form rows may have staff checkboxes/formulas.
            z.strictObject({ formulaValue: z.string() }),
            z.strictObject({ boolValue: z.boolean() }),
          ]).optional(),
        })).max(maxColumns).default([]),
      })).min(1).max(maxRows),
    })).min(1).max(11),
  })).length(1),
})
type GridData = z.output<typeof grid>['sheets'][number]['data'][number]

function cellValue(row: GridData['rowData'][number] | undefined, col = 0, historical = false) {
  const value = row?.values[col]?.userEnteredValue
  if (!value) return null
  if ('stringValue' in value) return value.stringValue
  if ('numberValue' in value) return value.numberValue
  if (historical) return null // Never use a formula as proof of a prior response.
  return unreadable()
}

function columnName(index: number) {
  let name = ''
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    name = String.fromCharCode(65 + (n - 1) % 26) + name
  }
  return name
}

const fields = 'spreadsheetId,properties(timeZone),sheets(properties(sheetId,title,sheetType,' +
  'gridProperties(rowCount,columnCount)),data(startRow,startColumn,rowData(values(userEnteredValue))))'

function unreadable(): never {
  throw new Error('CARD_READ_UNCONFIRMED')
}

function resolveColumn(headers: CardConfig['headers'], ref: Header, titles: unknown[]) {
  const title = titleOf(ref)
  const matches = titles.flatMap((s, i) => normalized(s) === normalized(title) ? [i] : [])
  const index = typeof ref === 'string' ? matches[0] : ref.column - 1
  if (titles[index] !== title) unreadable()
  // The form asks for a phone on both pages. Both columns must be pinned
  // explicitly if those titles repeat. Never bind the learner to page two.
  if (matches.length > 1) {
    const first = ref === headers.studentPhone
    const second = ref === headers.address?.studentPhone
    if (typeof ref === 'string' || matches.length !== 2 || (!first && !second) ||
      matches[first ? 0 : 1] !== index ||
      (headers.address && titleOf(headers.address.studentPhone) !== titleOf(headers.studentPhone))) unreadable()
  }
  return index
}

// Only request the first row and the specific columns that were verified.
// Use unbounded column ranges so a new response cannot fall past a stale last row.
async function snapshot(api: SheetsApi, config: CardConfig, columns: number[]) {
  const query = new URLSearchParams({ fields })
  const prefix = "'" + config.title.replace(/'/g, "''") + "'!"
  query.append('ranges', prefix + '1:1')
  for (const index of columns) {
    const col = columnName(index)
    query.append('ranges', prefix + col + ':' + col)
  }
  const result = grid.safeParse(await api.call('GET', '/spreadsheets/' + config.spreadsheetId + '?' + query))
  if (!result.success || result.data.spreadsheetId !== config.spreadsheetId) unreadable()
  const { properties, data } = result.data.sheets[0]
  if (properties.sheetId !== config.sheetId || properties.title !== config.title ||
      data.length !== columns.length + 1 || data.some(d => d.startRow !== 0)) unreadable()
  const { rowCount, columnCount } = properties.gridProperties
  const [header, ...blocks] = data
  const row = header.rowData[0]
  if (header.startColumn !== 0 || header.rowData.length !== 1 || row.values.length > columnCount) unreadable()
  const headers = row.values.map((_, index) => cellValue(row, index))
  const refs = references(config.headers)
  const indices = refs.map(ref => resolveColumn(config.headers, ref, headers))
  if (new Set(indices).size !== indices.length) unreadable()
  if (config.headers.address) {
    const pageBreak = indices.length - Object.keys(config.headers.address).length
    if (Math.max(...indices.slice(0, pageBreak)) >= Math.min(...indices.slice(pageBreak))) unreadable()
  }
  const byHeader = new Map<Header, GridData['rowData']>()
  for (const [i, block] of blocks.entries()) {
    const index = columns[i]
    const name = headers[index]
    if (index !== indices[i] || block.startColumn !== index || typeof name !== 'string' ||
        block.rowData.length > rowCount || block.rowData.some(r => r.values.length > 1) ||
        cellValue(block.rowData[0]) !== name) unreadable()
    byHeader.set(refs[i], block.rowData)
  }
  return { indices, byHeader }
}

// The workbook must be in Asia/Seoul. A Sheets serial is a wall-clock date,
// including its fractional day, with no UTC offset of its own.
function submittedAt(value: unknown): number {
  if (typeof value === 'number' && value > 0 && value < 3_000_000) {
    return Date.UTC(1899, 11, 30, -9) + Math.round(value * 86_400_000)
  }
  if (typeof value !== 'string') return NaN
  const text = value.trim()
  if (instant.safeParse(text).success) return Date.parse(text)
  const match = /^(\d{4})\.\s*(\d{1,2})\.\s*(\d{1,2})\.?\s+(오전|오후)\s+(\d{1,2}):(\d{2}):(\d{2})$/.exec(text)
  if (!match || +match[5] < 1 || +match[5] > 12) return NaN
  const [, year, month, day, half, hour, minute, second] = match
  const hours = +hour % 12 + (half === '오후' ? 12 : 0)
  const date = [year, month, day].map(n => n.padStart(2, '0')).join('-')
  const local = date + 'T' + String(hours).padStart(2, '0') + ':' + minute + ':' + second + '+09:00'
  return instant.safeParse(local).success ? Date.parse(local) : NaN
}

function mobile(value: unknown) {
  if (value === null) return ''
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return null
  const text = String(value).trim()
  if (!text) return ''
  // Sheets can store an 010 number as a numeric cell without its leading zero.
  const match = /^(?:010|10|\+?82[ .-]?10)[ .-]?(\d{4})[ .-]?(\d{4})$/.exec(text)
  return match ? '010' + match[1] + match[2] : null
}

function hasAddress(value: unknown) {
  const text = normalized(value).replace(/\s/g, '')
  return /[\p{L}\p{N}]/u.test(text) && !/^(?:없음|없습니다|해당없음|미정|미입력|N\/?A|X)$/i.test(text)
}

function identityKeys(name: string, phone: string | null, guardian: string | null) {
  return [name && 'name:' + name.replace(/ /g, ''), phone, guardian].filter((s): s is string => !!s)
}

// Operon assigns random IDs when staff create campus classes. Only derive an
// answer when it matches one active class and the original registration label.
// Never use the Google response to choose a class or rewrite a registration.
const sectionList = z.array(z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('online') }),
  z.object({ mode: z.literal('offline'), classId: label, enabled: z.boolean(), campus: label, schedule: label }),
]))
function resolveClasses(source: CardConfig, students: CardStudent[], sections: unknown) {
  const aliases = source.campusAnswers
  if (!aliases) return
  const parsed = sectionList.safeParse(sections)
  if (!parsed.success) return
  const choices = new Map<string, Set<string>>()
  const eligible = new Set<string>()
  for (const section of parsed.data) {
    if (section.mode !== 'offline' || !section.enabled) continue
    const { campus, schedule, classId } = section
    if (!Object.hasOwn(aliases, campus)) continue
    for (const answer of aliases[campus]) {
      const candidates = choices.get(answer) ?? new Set<string>()
      candidates.add(classId)
      choices.set(answer, candidates)
    }
    if (students.some(s => s.mode === 'offline' && s.classId === classId) &&
        students.every(s => s.classId !== classId || s.classLabel === campus + ' · ' + schedule))
      eligible.add(classId)
  }
  const explicit = new Set(Object.keys(source.classAnswers))
  for (const [answer, candidates] of choices) {
    const [id] = candidates
    if (candidates.size === 1 && eligible.has(id) && !explicit.has(id)) {
      if (!Object.hasOwn(source.classAnswers, id)) source.classAnswers[id] = []
      source.classAnswers[id].push(answer)
    }
  }
}

async function checkedSnapshot(api: SheetsApi, source: CardConfig) {
  const { indices } = await snapshot(api, source, [])
  const { byHeader } = await snapshot(api, source, indices)
  const h = source.headers
  const start = Date.parse(source.startsAt)
  let prior = 0, current = 0, needsReview = 0
  const length = Math.max(...Array.from(byHeader.values(), values => values.length))
  for (let i = 1; i < length; i++) {
    const stamp = cellValue(byHeader.get(h.timestamp)?.[i])
    const when = submittedAt(stamp)
    // Only a trustworthy literal timestamp can exempt an archived row from
    // current cell validation. Ambiguous dates still follow the usual checks.
    const historical = when < start
    const name = cellValue(byHeader.get(h.name)?.[i],0,historical)
    const phone = cellValue(byHeader.get(h.studentPhone)?.[i],0,historical)
    if (!historical) for (const column of byHeader.values()) cellValue(column[i])
    if (stamp === null && name === null && phone === null) continue
    if (!Number.isFinite(when) || when > Date.now() || !normalized(name) || !mobile(phone)) needsReview++
    else if (historical) prior++
    else current++
  }
  if (source.requirePriorResponse && !prior) unreadable()
  return { byHeader, summary: { checkedColumns: indices.length, prior, current, needsReview } }
}

// Explicit read-only connection test works before any confirmed registrations.
// Only counts are returned. No DB client, messaging service or write calls.
export async function verifyCardSource(api: SheetsApi, config: CardConfig) {
  const source = cardConfig(config)
  try { return (await checkedSnapshot(api, source)).summary }
  catch { unreadable() }
}

// Keep only the outcome for each registration. Neither a row nor an address
// leaves this lookup. A name alone must never override a unique learner phone.
function matchCards(config: CardConfig, students: CardStudent[],
  columns: Map<Header, GridData['rowData']>, now: number, sections:unknown) {
  const start = Date.parse(config.startsAt)
  const results = new Map<string, CardResult>()
  const candidates = new Map<string, CardStudent[]>()
  for (const student of students) {
    const { studentKey, name, studentPhone, guardianPhone, mode } = student
    if (!studentKey || results.has(studentKey)) unreadable()
    const valid = normalized(name) && /^010\d{8}$/.test(studentPhone) &&
      (guardianPhone === null || (/^010\d{8}$/.test(guardianPhone) && studentPhone !== guardianPhone))
    results.set(studentKey, {
      status: valid ? 'missing' : 'review', reason: valid ? null : 'invalid',
      shipping: mode === 'offline' ? 'pickup' : 'pending',
    })
    for (const key of identityKeys(normalized(name), studentPhone, guardianPhone)) {
      const group = candidates.get(key) ?? []
      group.push(student)
      candidates.set(key, group)
    }
  }

  const h = config.headers
  // Compare identity against the entire roster. Resolve campus answers only
  // within the student's product, even if another product uses the same IDs.
  const classes = new Map<string,Map<string,string|null>>()
  for (const id of new Set(students.map(s=>s.productId??operonId))) {
    const source=cardConfig(config)
    if (id!==operonId) source.classAnswers=source.classAnswers.online ? {online:source.classAnswers.online} : {}
    resolveClasses(source,students.filter(s=>(s.productId??operonId)===id),
      Array.isArray(sections)?sections.filter(s=>(s?.productId??operonId)===id):sections)
    const matches=new Map<string,string|null>()
    for (const [classId, answers] of Object.entries(source.classAnswers)) {
      for (const answer of new Set(answers)) matches.set(answer, matches.has(answer) ? null : classId)
    }
    classes.set(id,matches)
  }
  const count = Math.max(...Array.from(columns.values(), column => column.length))
  for (let i = 1; i < count; i++) {
    const read = (header: Header) => cellValue(columns.get(header)?.[i])
    const when = submittedAt(read(h.timestamp))
    if (when < start) continue
    const name = normalized(read(h.name))
    const phone = mobile(read(h.studentPhone))
    const guardian = mobile(read(h.guardianPhone))
    const answer = read(h.class)
    const learners = phone ? candidates.get(phone)?.filter(s => s.studentPhone === phone) : undefined
    // An exact name + unique learner number rules out name-only homonyms.
    // Keep every phone collision (including role swaps and shared guardians)
    // and fall back to all candidates on a missing, ambiguous or wrong identity.
    const identified = learners?.length === 1 && normalized(learners[0].name) === name
    const matches = new Set(identityKeys(identified ? '' : name, phone, guardian).flatMap(key => candidates.get(key) ?? []))
    for (const student of matches) {
      const { studentKey, mode } = student
      const previous = results.get(studentKey)!
      let reason: CardResult['reason'] = null
      if (previous.status !== 'missing') reason = previous.reason === 'invalid' ? 'invalid' : 'duplicate'
      else if (!Number.isFinite(when) || when > now) reason = 'invalid'
      // The form explicitly permits self-paying learners to repeat their own
      // phone in the guardian field. Never use that field as a learner number.
      else if (matches.size !== 1 || name !== normalized(student.name) || phone !== student.studentPhone ||
        !guardian || (guardian !== phone && student.guardianPhone && student.guardianPhone !== guardian)) {
        reason = 'identity'
      } else if (typeof answer !== 'string' || classes.get(student.productId??operonId)?.get(answer) !== student.classId) reason = 'class'
      const result: CardResult = {
        status: reason ? 'review' : 'submitted', reason, shipping: mode === 'offline' ? 'pickup' : 'pending',
      }
      if (!reason && mode === 'online' && h.address !== null) {
        const addressee = normalized(read(h.address.name))
        const deliveryPhone = mobile(read(h.address.studentPhone))
        if ((addressee && addressee !== name) || (deliveryPhone !== '' && deliveryPhone !== phone)) {
          result.status = 'review'
          result.reason = 'identity'
        } else {
          const complete = addressee && deliveryPhone && /^\d{5}$/.test(String(read(h.address.postalCode)).trim()) &&
            hasAddress(read(h.address.street)) && hasAddress(read(h.address.detail))
          result.shipping = complete ? 'provided' : 'incomplete'
        }
      }
      results.set(studentKey, result)
    }
  }
  return results
}

export async function readCards(api: SheetsApi, config: CardConfig, students: CardStudent[], sections?: unknown): Promise<Map<string, CardResult>> {
  const source = cardConfig(config)
  if (!students.length) return new Map()
  if (Date.parse(source.startsAt) > Date.now()) unreadable()
  if (students.every(student => student.mode === 'offline')) source.headers.address = null
  try {
    const { byHeader } = await checkedSnapshot(api, source)
    return matchCards(source, students, byHeader, Date.now(), sections)
  } catch {
    // Google request errors and validator diagnostics can contain private data.
    unreadable()
  }
}

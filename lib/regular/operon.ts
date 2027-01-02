import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { daechionClient } from '../daechion/client'
import { firstLessonTarget } from '../daechion/first-lesson'
import { canSelectLessons } from './lms-store'
import type { LedgerClient } from '../daechion/ledger'
import { parseOffer, regularDetailsSchema, sectionSchema, type RegularOffer, type RegularSection } from './policy'
import { operonId, operon, isRegularProductId, isExtraProductId, regularProductPattern,
  type OperonLecture, type OperonSettings, type PublicOffer, type RegularProductSummary } from './public'

export type Catalog = { tenantId: string; lectures: OperonLecture[] }
export type OperonFlags = { publicEnabled: boolean; intakeEnabled: boolean }
export class OperonError extends Error {
  constructor(message: string, readonly status = 400) { super(message) }
}

const text = (max: number) => z.string().regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u)
  .normalize('NFC').trim().min(1).max(max).transform(s => s.replace(/\s+/gu, ' '))
const positiveId = z.string().regex(/^[1-9]\d*$/).refine(s => Number.isSafeInteger(Number(s)))
const price = z.number().int().positive().max(2147483647)
const settingsSchema = z.strictObject({
  details: regularDetailsSchema.optional(),
  onlineTuition: price, offlineTuition: price, textbookFee: price,
  lectureId: positiveId, lessonId: positiveId, offlineLectureIds: z.array(positiveId).min(1).max(30),
  classes: z.array(z.strictObject({
    classId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/).refine(v => v !== 'online'),
    campus: text(80), schedule: text(160),
  })).min(1).max(40),
})
const distinct = (items: string[]) => new Set(items).size === items.length

export function operonSettings(value: unknown): OperonSettings {
  const parsed = settingsSchema.safeParse(value)
  if (!parsed.success) throw new OperonError('수강료, 교재비와 강의·반 설정을 확인해 주세요.')
  const s = parsed.data
  if (Math.max(s.onlineTuition, s.offlineTuition) + s.textbookFee > 2147483647)
    throw new OperonError('교재비를 포함한 첫 달 금액이 너무 큽니다.')
  if (!distinct(s.offlineLectureIds) || !distinct(s.classes.map(c => c.classId)) ||
      !distinct(s.classes.map(c => (c.campus + ' · ' + c.schedule).replace(/\s/g, '').toLowerCase())))
    throw new OperonError('중복된 현강 강의 또는 같은 캠퍼스의 같은 반이 있습니다.')
  return s
}

export async function getOperonCatalog(env: Record<string, string | undefined>, fetcher?: typeof fetch): Promise<Catalog> {
  try {
    if (env.DAECHION_ADMIN_ENABLED !== 'true' || !env.DAECHION_API_KEY || !env.DAECHION_TENANT_ID) throw Error()
    const client = daechionClient({ apiKey: env.DAECHION_API_KEY, fetcher })
    const tenantId = String((await client.me()).tenantId)
    if (tenantId !== env.DAECHION_TENANT_ID) throw Error()
    const lectures = (await client.lectures('available')).map(l => ({
      id: String(l.id), name: l.name, opened: l.opened,
      lessons: l.weeklyLectures.map(w => ({ id: String(w.id), name: w.name })),
    }))
    if (!distinct(lectures.map(l => l.id))) throw Error()
    return { tenantId, lectures }
  } catch {
    throw new OperonError('대치온 강의 목록을 확인할 수 없습니다. 연결 상태를 확인해 주세요.', 503)
  }
}

function firstOperonLesson(catalog: Catalog, lectureId: string, pinnedId: string) {
  try {
    return String(firstLessonTarget(catalog.lectures.filter(l => l.id === lectureId).map(l => ({
      id: Number(l.id), opened: l.opened, weeklyLectures: l.lessons.map(w => ({ id: Number(w.id) })),
    })), Number(lectureId), [Number(pinnedId)]))
  } catch {
    throw new OperonError('강의의 첫 차시가 달라졌습니다. 강의 목록을 새로고침하고 1~4주 차시를 확인해 주세요.')
  }
}

// Worker only. The confirmed payment makes the target available immediately,
// independently of the roster export. Recheck the original pin against a fresh catalog.
export async function paidOperonOnlineTarget(db: LedgerClient, registrationId: string, catalog: Catalog) {
  const { rows: [registration] } = await db.query(`SELECT r.student_key, r.section
    FROM regular27.registrations r JOIN regular27.bills b ON b.registration_id=r.id
    WHERE r.id=$1 AND r.source='web' AND r.mode='online' AND r.state='confirmed'
      AND b.paid_at IS NOT NULL AND r.web_quote->>'productId' ~ $2
      AND r.web_quote->>'productId'=coalesce(r.section->>'productId','operon-2027')
      AND r.section=r.web_quote->'section'`, [registrationId, regularProductPattern])
  if (!registration) return null
  const section = sectionSchema.safeParse(registration.section).data
  if (typeof registration.student_key !== 'string' || section?.mode !== 'online' ||
      !section.enabled || section.tenantId !== catalog.tenantId)
    throw new OperonError('신청에 연결된 대치온 강의를 확인해 주세요.', 409)
  return {
    studentKey: registration.student_key, tenantId: catalog.tenantId, lectureId: section.lectureId,
    lessonId: firstOperonLesson(catalog, section.lectureId, section.lessonId), commonLibrary: true,
  }
}

export function makeOperon(s: OperonSettings, catalog: Catalog, published: boolean, productId:string=operonId): RegularOffer {
  if (!isRegularProductId(productId) || (productId !== operonId && !s.details))
    throw new OperonError('정규반 상품 정보를 확인해 주세요.')
  if (s.details && s.details.image !== '/images/suri.jpg' && !s.details.image.startsWith('/api/images/'+productId+'-'))
    throw new OperonError('이 상품에 올린 이미지를 선택해 주세요.')
  const snapshot=s.details ? {productId, productName:s.details.name} : {}
  const lecture = (id: string, firstOnly: boolean) => {
    const item = catalog.lectures.find(l => l.id === id)
    if (!item?.opened || !item.lessons.length || !distinct(item.lessons.map(w => w.id)))
      throw new OperonError('연결할 강의가 종료되었거나 차시를 확인할 수 없습니다. 강의 목록을 새로고침해 주세요.')
    if (published && !canSelectLessons(item.lessons,firstOnly))
      throw new OperonError('강의 '+id+'의 차시 이름이 비어 있거나 중복되는지 확인해 주세요. 현강은 강의당 최대 20차시까지 연결할 수 있습니다.')
    return item
  }
  // The read-only ID confirms what the administrator saw. Only the server can
  // choose the first lesson, in the LMS order, regardless of calendar dates.
  lecture(s.lectureId,true)
  const lessonId = firstOperonLesson(catalog, s.lectureId, s.lessonId)
  s.offlineLectureIds.forEach(id=>lecture(id,false))
  const tenantId = catalog.tenantId
  return parseOffer({
    productId, visible: true, webPublished: published, year: 2027,
    ...(s.details && {details:s.details}),
    revision: randomUUID(), onlineTuition: s.onlineTuition, offlineTuition: s.offlineTuition,
    textbookFee: s.textbookFee,
    sections: [
      { ...snapshot, classId: 'online', mode: 'online', enabled: true, tenantId, lectureId: s.lectureId, lessonId },
      ...s.classes.map(c => ({ ...snapshot, ...c, mode: 'offline', enabled: true, tenantId, lectureIds: s.offlineLectureIds })),
    ],
  })
}

function restore(offer: RegularOffer) {
  const [web, ...classes] = offer.sections
  if (!isRegularProductId(offer.productId) || (offer.productId!==operonId && !offer.details) ||
      offer.year !== 2027 || typeof offer.webPublished !== 'boolean' ||
      web?.mode !== 'online' || web.classId !== 'online' || !web.enabled || classes[0]?.mode !== 'offline')
    throw new OperonError('저장된 정규반 수업 설정을 확인해 주세요.', 409)
  const offlineLectureIds = classes[0].lectureIds
  const settings = operonSettings({
    ...(offer.details && {details:offer.details}),
    onlineTuition: offer.onlineTuition, offlineTuition: offer.offlineTuition,
    textbookFee: offer.textbookFee, lectureId: web.lectureId, lessonId: web.lessonId, offlineLectureIds,
    classes: classes.map(c => {
      if (!c.enabled || c.mode !== 'offline' || c.tenantId !== web.tenantId ||
          !isDeepStrictEqual(c.lectureIds, offlineLectureIds))
        throw new OperonError('저장된 현강 연결 범위를 다시 확인해 주세요.', 409)
      return { classId: c.classId, campus: c.campus, schedule: c.schedule }
    }),
  })
  return { offer, settings, tenantId: web.tenantId }
}

export async function readOperon(db: LedgerClient, productId:string=operonId) {
  if (!isRegularProductId(productId)) throw new OperonError('정규반 상품을 찾을 수 없습니다.',404)
  const { rows: [row] } = productId===operonId
    ? await db.query('SELECT offer, roster_imported_at FROM regular27.intake WHERE singleton')
    : await db.query(`SELECT p.offer,i.roster_imported_at FROM regular27.intake i
        LEFT JOIN regular27.products p ON p.product_id=$1 WHERE i.singleton`,[productId])
  if (!row) throw new OperonError('정규반 저장소를 확인해 주세요.', 503)
  const current=row.offer ? restore(parseOffer(row.offer)) : null
  if (current && current.offer.productId!==productId) throw new OperonError('정규반 상품을 확인해 주세요.',409)
  return {current, ready: !!row.roster_imported_at}
}

export async function productSummaries(db:LedgerClient, admin:boolean):Promise<RegularProductSummary[]> {
  const {rows}=await db.query(`SELECT product_id,offer FROM (
    SELECT $1::text AS product_id,offer,NULL::timestamptz AS created_at FROM regular27.intake WHERE singleton
    UNION ALL SELECT product_id,offer,created_at FROM regular27.products
    ) p WHERE offer IS NOT NULL AND ($2::boolean OR offer->>'webPublished'='true')
    ORDER BY created_at NULLS FIRST,product_id`,[operonId,admin])
  return rows.flatMap(row=>{
    try {
      const {offer}=restore(parseOffer(row.offer))
      if(offer.productId!==row.product_id)throw new OperonError('잘못된 정규반 상품 정보입니다.',409)
      const {productId,details,onlineTuition,offlineTuition,textbookFee}=offer
      const {name,description,image,duration,keywords}=operon
      return [{productId,details:details??{name,description,image,duration,keywords:[...keywords]},
        onlineTuition,offlineTuition,textbookFee,published:offer.webPublished===true,version:offer.revision}]
    } catch(e) {
      if(admin)throw e
      // Do not let one invalid row suppress the other public offers.
      console.error('REGULAR_INVALID_CATALOG_ENTRY')
      return []
    }
  })
}
export type StoredOperon = Awaited<ReturnType<typeof readOperon>>

const stale = () => new OperonError('다른 관리자가 설정을 변경했습니다. 최신 설정을 불러와 다시 확인해 주세요.', 409)

// A conditional update prevents a slow catalog check from replacing a newer revision.
export async function saveOperon(db: LedgerClient, version: string | null, offer: RegularOffer, publish: boolean) {
  const { current } = await readOperon(db,offer.productId)
  if ((current?.offer.revision ?? null) !== version) throw stale()
  if (current?.offer.webPublished) throw new OperonError('먼저 비공개로 전환해 주세요.', 409)
  const next = restore(offer)
  if (offer.hiddenFromRevision || publish !== offer.webPublished || (publish && (!current || current.tenantId !== next.tenantId ||
    !isDeepStrictEqual(next.settings, current.settings))))
    throw new OperonError('변경된 설정을 비공개로 저장한 뒤 공개해 주세요.', 409)
  if(isExtraProductId(offer.productId)){
    const result=version===null
      ? await db.query(`INSERT INTO regular27.products(product_id,offer)
          VALUES($1,$2::jsonb) ON CONFLICT(product_id) DO NOTHING RETURNING product_id`,
        [offer.productId,JSON.stringify(offer)])
      : await db.query(`UPDATE regular27.products SET offer=$2::jsonb WHERE product_id=$1
          AND offer->>'revision'=$3 AND offer->>'webPublished'='false' RETURNING product_id`,
        [offer.productId,JSON.stringify(offer),version])
    if(result.rows.length!==1)throw stale()
    return
  }
  const result = await db.query(
    "UPDATE regular27.intake SET offer=$1::jsonb WHERE singleton AND (offer->>'revision') IS NOT DISTINCT FROM $2::text RETURNING singleton",
    [JSON.stringify(offer), version])
  if (result.rows.length !== 1) throw stale()
}

// Hiding a class must remain possible during an LMS outage.
export async function hideOperon(db: LedgerClient, version: string, allowHiddenStaff = false, productId:string=operonId) {
  // Only this transition can authorize the last published settings for
  // staff-only intake. Any subsequent save replaces the full JSON with a draft.
  if(!isRegularProductId(productId))throw stale()
  const result = await db.query(productId===operonId
    ? "UPDATE regular27.intake SET offer=offer || $1::jsonb WHERE singleton AND offer->>'productId'=$2 AND offer->>'revision'=$3 AND offer->>'webPublished'='true' RETURNING singleton"
    : "UPDATE regular27.products SET offer=offer || $1::jsonb WHERE product_id=$2 AND offer->>'revision'=$3 AND offer->>'webPublished'='true' RETURNING product_id",
    [JSON.stringify({ webPublished: false, revision: randomUUID(),
      ...(allowHiddenStaff && {hiddenFromRevision: version}) }), productId, version])
  if (result.rows.length !== 1) throw stale()
}

export function classLabel(section: RegularSection) {
  return section.mode === 'online' ? '온라인' : section.campus + ' · ' + section.schedule
}
export function studentOffer(data: StoredOperon, flags: OperonFlags, preview: boolean): PublicOffer {
  const offer = data.current?.offer
  if (!offer || (!preview && (!offer.webPublished || !flags.publicEnabled)))
    throw new OperonError('현재 공개된 정규 수업이 없습니다.', 404)
  return {
    ...(offer.details && {details:offer.details,productId:offer.productId}),
    version: offer.revision, onlineTuition: offer.onlineTuition,
    offlineTuition: offer.offlineTuition, textbookFee: offer.textbookFee,
    sections: offer.sections.map(s => ({ classId: s.classId, mode: s.mode, label: classLabel(s) })),
    preview, accepting: !preview && data.ready && flags.intakeEnabled && flags.publicEnabled,
  }
}

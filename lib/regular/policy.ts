import { createHash } from 'node:crypto'
import { z } from 'zod'
import { isRegularProductId, operonId, extraProductPattern } from './public'

const messages = {
  INVALID_STUDENT: '학생 이름과 학생·보호자 연락처를 다시 확인해 주세요.',
  INVALID_ONSITE: '학생 정보와 반, 확인자와 현장 확인 근거를 다시 확인해 주세요.',
  INVALID_WEB: '학생 정보와 청구서·알림톡 수신 번호, 신청한 반을 다시 확인해 주세요.',
  OFFER_UNAVAILABLE: '현재 신청할 수 없는 수업입니다. 수업 목록에서 다시 확인해 주세요.',
  OFFER_CHANGED: '신청 내용이 달라졌습니다. 수강 방식과 반, 결제 금액을 다시 확인해 주세요.',
}

export class RegularPolicyError extends Error {
  constructor(public readonly code: keyof typeof messages) {
    super(messages[code])
    this.name = 'RegularPolicyError'
  }
}

// Never attach the raw request, Zod issues, phone numbers or staff notes to an error.
function checked<T>(schema: z.ZodType<T>, value: unknown, code: keyof typeof messages): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw new RegularPolicyError(code)
  return parsed.data
}

const singleLine = z.string().regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u).normalize('NFC')
const id = singleLine.min(1).max(100).regex(/^\S+$/u)
const won = z.number().int().positive().max(2147483647)
const phone = singleLine.max(40).transform(s => s.replace(/[ -]/g, '')).pipe(z.string().regex(/^010\d{8}$/))
export const studentSchema = z.strictObject({
  name: singleLine.trim().transform(s => s.replace(/\s+/gu, ' ')).pipe(z.string().max(80).regex(/\p{L}/u)),
  studentPhone: phone,
  guardianPhone: z.union([phone, singleLine.trim().length(0)]).nullish().transform(value => value || null),
}).refine(s => s.studentPhone !== s.guardianPhone)
export type RegularStudent = z.output<typeof studentSchema>

export function parseStudent(raw: unknown): RegularStudent {
  return checked(studentSchema, raw, 'INVALID_STUDENT')
}

const reference = singleLine.trim().min(1).max(200)
const evidence = z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('roster'), reference }),
    z.strictObject({ kind: z.literal('external'), reference }),
    z.strictObject({
      kind: z.literal('receipt'), reference, amount: won,
      paidOn: z.iso.date().regex(/^[1-9]/),
    }),
  ])
const checkedBy = singleLine.trim().min(1).max(40)
const onsiteSchema = z.strictObject({
  student: studentSchema, classId: id, checkedBy, evidence, noticePhone: phone.optional(),
  manualAccess: z.boolean().optional(),
  guardianReview: z.string().regex(/^[a-f0-9]{64}$/).optional(),
})
export type OnsiteRegistration = z.output<typeof onsiteSchema>
export type OnsiteEvidence = OnsiteRegistration['evidence']

// checkedBy is a record of who checked the evidence, never an access credential.
// The caller authenticates the administrator and checks classId against the current offer.
export function parseOnsite(raw: unknown): OnsiteRegistration {
  return checked(onsiteSchema, raw, 'INVALID_ONSITE')
}

export const editSchema = z.strictObject({
  id:z.uuidv4(), version:z.number().int().nonnegative(), student:studentSchema,
  noticePhone:phone, checkedBy, reason:reference, evidence:evidence.optional(), acknowledged:z.literal(true),
})

export const closedEditSchema=z.strictObject({
  action:z.literal('correctClosed'),id:z.uuidv4(),version:z.number().int().nonnegative(),
  student:studentSchema,checkedBy,reason:reference,identityChecked:z.literal(true),
})

const lmsId = id.regex(/^[1-9]\d*$/).refine(value => Number.isSafeInteger(Number(value)))
const courseName = singleLine.trim().min(1).max(40).refine(v=>!/#\{|https?:\/\//i.test(v))
const cover = new RegExp('^/api/images/(' + operonId + '|' + extraProductPattern +
  ')-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\\.(jpg|jpeg|png|webp|gif)$')
export const regularDetailsSchema = z.strictObject({
  name: courseName,
  description: z.string().trim().max(1500).refine(v=>!/[\p{Cc}\p{Cf}]/u.test(v.replace(/[\n\r\t]/g,''))),
  duration: singleLine.trim().max(120),
  keywords: z.array(singleLine.trim().min(1).max(32)).max(10),
  image: z.union([z.literal('/images/suri.jpg'),z.string().regex(cover)]),
})
// Copy the identity and name into each confirmed section. Jobs must still work
// after the catalogue is hidden, repriced, renamed or linked to another LMS class.
const productSnapshot = {
  productId: id.refine(isRegularProductId).optional(),
  productName: courseName.optional(),
}
export const sectionSchema = z.discriminatedUnion('mode', [
  z.strictObject({
    ...productSnapshot,
    classId: id, enabled: z.boolean(), mode: z.literal('online'),
    tenantId: id, lectureId: lmsId, lessonId: lmsId,
  }),
  z.strictObject({
    ...productSnapshot,
    classId: id, enabled: z.boolean(), mode: z.literal('offline'),
    campus: singleLine.trim().min(1).max(80), schedule: singleLine.trim().min(1).max(160),
    tenantId: id.optional(), lectureIds: z.array(lmsId).min(1).max(30).optional(),
  }),
]).refine(s => (s.productId === undefined) === (s.productName === undefined))
const offerSchema = z.strictObject({
  details: regularDetailsSchema.optional(),
  productId: id, year: z.number().int().min(1000).max(9999),
  revision: id, visible: z.literal(true),
  webPublished: z.boolean().optional(),
  hiddenFromRevision: z.uuidv4().optional(),
  onlineTuition: won, offlineTuition: won, textbookFee: won,
  sections: z.array(sectionSchema).min(1),
})
export type RegularSection = z.input<typeof sectionSchema>
export type RegularOffer = Omit<z.input<typeof offerSchema>, 'visible' | 'sections'> & {
  visible: boolean
  sections: readonly RegularSection[]
}

export function parseOffer(offer: unknown): RegularOffer {
  const product = checked(offerSchema, offer, 'OFFER_UNAVAILABLE')
  if (product.sections.some(s=>s.productId !== undefined && s.productId !== product.productId) ||
      (product.details && product.sections.some(s=>s.productName !== product.details?.name))) {
    throw new RegularPolicyError('OFFER_UNAVAILABLE')
  }
  const classIds = new Set(product.sections.map(s => s.classId))
  if (classIds.size !== product.sections.length || !product.sections.some(s => s.enabled)) {
    throw new RegularPolicyError('OFFER_UNAVAILABLE')
  }
  return product
}

const webSchema = z.strictObject({
  student: studentSchema,
  classId: id,
  payerPhone: phone.nullish(),
  noticePhone: phone.optional(),
})

// offer is read from the server's current catalog. No client prices or LMS IDs.
export function quoteWeb(offer: RegularOffer, raw: unknown) {
  const { student, classId, payerPhone, noticePhone } = parseWeb(raw)
  const product = parseOffer(offer)
  const section = product.sections.find(s => s.classId === classId)
  if (!section?.enabled) throw new RegularPolicyError('OFFER_UNAVAILABLE')
  const tuition = section.mode === 'online' ? product.onlineTuition : product.offlineTuition
  const total = checked(won, tuition + product.textbookFee, 'OFFER_UNAVAILABLE')
  const quote = {
    student, payerPhone, ...(noticePhone !== undefined && { noticePhone }),
    productId: product.productId, year: product.year,
    classId, mode: section.mode, section, revision: product.revision,
    tuition, textbookFee: product.textbookFee, total,
  }
  // Zod rebuilds the nested objects in schema order. This is a change detector,
  // not authorization, a payment receipt or an enrollment token.
  const snapshot = createHash('sha256').update(JSON.stringify(quote)).digest('hex')
  return { ...quote, snapshot }
}
export type WebQuote = ReturnType<typeof quoteWeb>

export function parseWeb(raw:unknown) {
  const {student,classId,payerPhone,noticePhone}=checked(webSchema, raw, 'INVALID_WEB')
  // Keep legacy quote hashes and request fingerprints stable when no recipient was selected.
  return {student,classId,payerPhone:payerPhone ?? student.guardianPhone ?? student.studentPhone,
    ...(noticePhone !== undefined && {noticePhone})}
}

export function confirmWeb(offer: RegularOffer, raw: unknown, expectedSnapshot: string): WebQuote {
  const current = quoteWeb(offer, raw)
  if (expectedSnapshot !== current.snapshot) throw new RegularPolicyError('OFFER_CHANGED')
  return current
}

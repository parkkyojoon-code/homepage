import { z } from 'zod'
import { readRegularBody, sameSite, type AdminPorts } from './admin-http'
import { IntakeError, readReceiptStatus, registerWeb } from './ledger'
import { quoteWeb, RegularPolicyError } from './policy'
import { isRegularProductId, operonId, type OperonBoard, type PublicQuote } from './public'
import { changedDraft, checkOperonRooms, requireOperonRooms } from './operon-readiness'
import {
  OperonError, classLabel, hideOperon, makeOperon, operonSettings, readOperon, saveOperon, studentOffer, productSummaries,
  type Catalog, type OperonFlags, type StoredOperon,
} from './operon'

export type SalePorts = AdminPorts & OperonFlags & {
  catalog():Promise<Catalog>
  discordCheck(revision:string,productId?:string):Promise<unknown>
}
const headers = { 'Cache-Control':'private, no-store', 'X-Robots-Tag':'noindex, nofollow' }
const json = (body:unknown, status=200) => Response.json(body, {status,headers})
const error = (message:string, status=400) => json({error:message},status)
const unavailable = () => error('현재 신청할 수 없는 수업입니다. 수업 목록을 확인해 주세요.',404)

function safeError(e: unknown) {
  if (e instanceof OperonError) return error(e.message, e.status)
  if (e instanceof RegularPolicyError) return error(e.message, 400)
  if (e instanceof IntakeError) {
    if (e.code === 'NOT_READY') return error('현재 신청 준비 중입니다.', 409)
    if (e.code === 'INVALID_KEY') return error('접수 번호를 확인해 주세요.')
    if (e.code === 'PAYER_BUSY') return error('같은 번호로 신청이 여러 건 들어와 접수되지 않았습니다. 10분 뒤 다시 시도하거나 학원에 문의해 주세요.',429)
    return error('같은 수강 대상의 접수 내역이나 연락처를 확인해야 합니다. 추가 신청 전에 학원으로 문의해 주세요.', 409)
  }
  return error('수업 정보를 확인하지 못했습니다. 잠시 후 다시 시도해 주세요.', 503)
}

function board(data: StoredOperon, flags: OperonFlags): OperonBoard {
  return {
    version:data.current?.offer.revision ?? null, settings:data.current?.settings ?? null,
    published:data.current?.offer.webPublished === true, publicEnabled:flags.publicEnabled,
    intakeEnabled:flags.publicEnabled && flags.intakeEnabled && data.ready,
  }
}

export function selectedProduct(request:Request) {
  const ids = new URL(request.url).searchParams.getAll('productId')
  if (!ids.length) return operonId
  if (ids.length!==1 || !isRegularProductId(ids[0])) throw new OperonError('정규반 상품을 찾을 수 없습니다.',404)
  return ids[0]
}

export async function regularProducts(ports:SalePorts, admin=false) {
  try {
    if (admin ? !ports.enabled : !ports.publicEnabled) return unavailable()
    if (admin && !await ports.authed()) return error('관리자 로그인이 필요합니다.',401)
    return json({products:await ports.run(db=>productSummaries(db,admin))})
  } catch(e) { return safeError(e) }
}

const version = z.uuidv4()
const saveInput = z.strictObject({ version:version.nullable(), published:z.boolean(), settings:z.unknown() })
export async function operonAdmin(request:Request, ports:SalePorts, lectures=false) {
  try {
    if (!ports.enabled) return unavailable()
    if (!await ports.authed()) return error('관리자 로그인이 필요합니다.', 401)
    const productId=selectedProduct(request)
    const read=()=>ports.run(db=>readOperon(db,productId))
    const check=(revision:string)=>ports.discordCheck(revision,productId)
    if (request.method === 'GET') {
      if (lectures) return json({ lectures:(await ports.catalog()).lectures })
      return json(board(await read(), ports))
    }
    if (lectures || !['PUT','PATCH','POST'].includes(request.method)) return error('지원하지 않는 요청입니다.',405)
    if (!sameSite(request,ports.origin)) return error('요청 출처를 확인해 주세요.',403)
    const body = await readRegularBody(request, 49152)
    if ('failure' in body) return body.failure
    if (request.method === 'POST') {
      const input=z.strictObject({action:z.literal('check-discord'),version}).safeParse(body.data)
      if (!input.success) return error('저장된 수업 설정을 확인해 주세요.')
      const draft=await read()
      if (!draft.current || draft.current.offer.webPublished || draft.current.offer.revision!==input.data.version)
        throw changedDraft()
      const rooms=await checkOperonRooms(input.data.version,draft.current.offer,check)
      return json({version:input.data.version,rooms})
    }
    if (request.method === 'PATCH') {
      const input=z.strictObject({version}).safeParse(body.data)
      if (!input.success) return error('저장된 설정을 다시 확인해 주세요.')
      await ports.run(db=>hideOperon(db,input.data.version,ports.allowHiddenStaff,productId))
    } else {
      const input = saveInput.safeParse(body.data)
      if (!input.success) return error('저장할 수업 설정을 확인해 주세요.')
      const settings = operonSettings(input.data.settings)
      // Re-read active LMS records even on publish. No database locks during network calls.
      const offer = makeOperon(settings,await ports.catalog(),input.data.published,productId)
      // A preview never authorizes publication. saveOperon then checks the
      // unchanged draft contents and revision again in a conditional update.
      if (input.data.published)
        requireOperonRooms(await checkOperonRooms(input.data.version,offer,check))
      await ports.run(db=>saveOperon(db,input.data.version,offer,input.data.published))
    }
    return json(board(await read(),ports))
  } catch(e) { return safeError(e) }
}

const contact = {
  version, classId:z.string().min(1).max(100), student:z.unknown(), payerPhone:z.string().min(1).max(40).optional(),
  noticePhone:z.string().min(1).max(40).optional(),
}
const snapshot = z.string().regex(/^[a-f0-9]{64}$/)
const webInput = z.discriminatedUnion('action', [
  z.strictObject({ ...contact, action:z.literal('quote') }),
  z.strictObject({ ...contact, action:z.literal('register'), snapshot, agreed:z.literal(true) }),
  z.strictObject({ action:z.literal('status'), snapshot }),
])

export async function operonStudent(request:Request, ports:SalePorts) {
  const preview = new URL(request.url).searchParams.get('preview') === '1'
  const read=()=>ports.run(db=>readOperon(db,selectedProduct(request)))
  try {
    if (preview ? !ports.enabled || !await ports.authed() : !ports.publicEnabled) return unavailable()
    const productId=selectedProduct(request)
    if (request.method === 'GET') return json({offer:studentOffer(await read(),ports,preview)})
    if (request.method !== 'POST') return error('지원하지 않는 요청입니다.',405)
    if (!sameSite(request,ports.origin)) return error('요청 출처를 확인해 주세요.',403)
    const body = await readRegularBody(request)
    if ('failure' in body) return body.failure
    const parsed = webInput.safeParse(body.data)
    if (!parsed.success) return error('신청 정보와 필수 확인 항목을 확인해 주세요.')
    const data = parsed.data
    const key = request.headers.get('Idempotency-Key') ?? ''
    if (data.action === 'status') {
      if (preview) return error('미리보기에서는 결제 상태를 확인할 수 없습니다.',403)
      if (!z.uuidv4().safeParse(key).success) return error('접수 번호를 확인해 주세요.')
      // An existing receipt remains readable after sales close. Neither the
      // current offer nor a provider request is needed to read its status.
      const status = await ports.run(db=>readReceiptStatus(db,key,data.snapshot,productId))
      return status ? json({status}) : error('접수 내역을 확인할 수 없습니다. 학원에 문의해 주세요.',404)
    }
    if (!preview && !ports.intakeEnabled) return error('현재 신청 준비 중입니다.',409)
    const applicant = {student:data.student,classId:data.classId,payerPhone:data.payerPhone,noticePhone:data.noticePhone}
    if (data.action === 'register') {
      if (preview) return error('미리보기에서는 신청을 접수할 수 없습니다.',403)
      // A retry must recover the original result even after a change to the catalog.
      const result = await ports.run(db=>registerWeb(db,key,applicant,data.snapshot,
        {productId,version:data.version,agreed:true}))
      return json({duplicate:result.duplicate}, result.duplicate ? 200 : 201)
    }
    const stored = await read()
    const offer = studentOffer(stored,ports,preview)
    if (!preview && !offer.accepting) return error('현재 신청 준비 중입니다.',409)
    if (data.version !== offer.version) return json({error:'수업 설정이 변경됐습니다. 수강 방식과 반, 금액을 다시 확인해 주세요.',offer},409)
    const q = quoteWeb(stored.current!.offer,applicant)
    const quote:PublicQuote = { snapshot:q.snapshot, classLabel:classLabel(q.section),
      mode:q.mode,tuition:q.tuition,textbookFee:q.textbookFee,total:q.total }
    return json({quote})
  } catch (e) {
    if (e instanceof RegularPolicyError && e.code==='OFFER_CHANGED') {
      try {return json({error:e.message,offer:studentOffer(await read(),ports,preview)},409)}
      catch (reloadError) {return safeError(reloadError)}
    }
    return safeError(e)
  }
}

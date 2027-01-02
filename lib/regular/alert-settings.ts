import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { handleRecipientCheck } from './recipient-verification'
import { type AdminPorts, readRegularBody, sameSite } from './admin-http'

const recipient = z.string().max(32).trim().regex(/^(?:010[- ]?\d{4}[- ]?\d{4})?$/)
  .transform(v => v.replace(/[ -]/g, '') || null)
const update = z.strictObject({version:z.uuid(), registrationPhone:recipient, errorPhone:recipient})

export type AlertSettings = {
  version:string
  registrationPhone:string
  errorPhone:string
  registrationVerified:boolean
  errorVerified:boolean
  verificationReady:boolean
  registrationReady:boolean
  errorReady:boolean
  workerStatus:'waiting'|'active'|'stale'
  reviewCount:number
}

const fields = `version,registration_phone,error_phone,registration_ready,error_ready,worker_seen_at,
  registration_verified,error_verified,verification_ready`
const read = `SELECT ${fields} FROM regular27.alert_settings WHERE singleton`
// A change to one recipient must not reset the other alert's start time.
// Replacing a number never routes earlier events to a new recipient.
const write = `UPDATE regular27.alert_settings SET
  registration_since=CASE WHEN $2::text IS NULL THEN NULL
    WHEN registration_phone IS DISTINCT FROM $2 THEN now() ELSE registration_since END,
  error_since=CASE WHEN $3::text IS NULL THEN NULL
    WHEN error_phone IS DISTINCT FROM $3 THEN now() ELSE error_since END,
  registration_phone=$2, error_phone=$3, version=$4
  WHERE singleton AND version=$1 RETURNING ${fields}`
const summary = `SELECT version,
  coalesce(registration_phone,'') AS "registrationPhone", coalesce(error_phone,'') AS "errorPhone",
  registration_verified AS "registrationVerified", error_verified AS "errorVerified",
  verification_ready AS "verificationReady",
  registration_ready AS "registrationReady", error_ready AS "errorReady",
  CASE WHEN worker_seen_at IS NULL THEN 'waiting' WHEN worker_seen_at<now()-interval '3 minutes'
    THEN 'stale' ELSE 'active' END AS "workerStatus",
  (SELECT count(*)::int FROM regular27.alert_deliveries
    WHERE state='review' OR (state='sending' AND started_at<now()-interval '3 minutes')) AS "reviewCount"
  FROM settings`

const json = (body:unknown,status=200) => Response.json(body,{status,headers:{
  'Cache-Control':'private, no-store', 'X-Robots-Tag':'noindex, nofollow',
}})
const unavailable = () => json({error:'운영 알림 설정을 확인할 수 없습니다. 잠시 후 다시 불러와 주세요.'},503)

export async function regularAlertSettings(request:Request,ports:AdminPorts) {
  try {
    if (!ports.enabled) return json({error:'정규반 등록을 준비 중입니다.'},404)
    if (!await ports.authed()) return json({error:'관리자 로그인이 필요합니다.'},401)
    const saving = request.method==='PUT'
    const params:unknown[] = []
    if (saving || request.method==='POST') {
      if (!sameSite(request,ports.origin)) return json({error:'요청 출처를 확인할 수 없습니다.'},403)
      const body = await readRegularBody(request,1024)
      if ('failure' in body) return body.failure
      if(request.method==='POST'){
        const checked=await ports.run(db=>handleRecipientCheck(db,body.data))
        if('error' in checked)return json({error:checked.error},checked.status)
        return json({ok:true})
      }
      const result = update.safeParse(body.data)
      if (!result.success) return json({error:'수신 번호는 010으로 시작하는 11자리를 입력하거나 비워 주세요.'},400)
      const {version,registrationPhone,errorPhone} = result.data
      params.push(version,registrationPhone,errorPhone,randomUUID())
    } else if (request.method!=='GET') return json({error:'지원하지 않는 요청입니다.'},405)
    const {rows:[settings]} = await ports.run(db=>db.query<AlertSettings>(
      `WITH settings AS (${saving?write:read}) ${summary}`,params))
    if (!settings) return saving
      ? json({error:'알림 설정이 변경됐습니다. 최신 설정을 다시 불러온 뒤 수정해 주세요.'},409)
      : unavailable()
    return json(settings)
  } catch {
    return unavailable()
  }
}

import {randomInt, scryptSync, timingSafeEqual} from 'node:crypto'
import {z} from 'zod'
import {automationTransaction as transaction} from '../daechion/automation-store'
import type {LedgerClient} from '../daechion/ledger'

const request=z.strictObject({
  version:z.uuid(),kind:z.enum(['registration','error']),
  code:z.string().regex(/^[0-9]{6}$/).optional(),
})
const digest=(id:string,code:string)=>scryptSync(code,id,32)
type Result={ok:true}|{error:string;status:number}
const failed=(error:string,status=400):Result=>({error,status})

// A challenge belongs to one saved version and purpose. The sender resolves
// the phone from that version; never accept an arbitrary destination here.
export async function handleRecipientCheck(db:LedgerClient,body:unknown):Promise<Result>{
  const input=request.safeParse(body)
  if(!input.success)return failed('저장된 번호와 인증번호 6자리를 확인해 주세요.')
  const {version,kind,code}=input.data
  return transaction(db,async()=>{
    const {rows:[s]}=await db.query(`SELECT ${kind}_phone AS phone,${kind}_verified AS verified,
      verification_ready AND worker_seen_at>now()-interval '3 minutes' AS ready
      FROM regular27.alert_settings WHERE singleton AND version=$1 FOR UPDATE`,[version])
    if(!s?.phone||s.verified)return failed('번호 설정을 다시 불러와 주세요.',409)
    const params=[version,kind]
    if(!code){
      if(!s.ready)return failed('인증용 알림톡이 아직 준비되지 않았습니다.',409)
      const {rows:[rate]}=await db.query(`SELECT count(*)>=5 OR
        coalesce(max(requested_at)>now()-interval '1 minute',false) AS limited
        FROM regular27.recipient_checks WHERE kind=$1 AND requested_at>now()-interval '1 hour'`,[kind])
      if(rate.limited)return failed('인증번호는 1분에 한 번, 1시간에 5번까지 요청할 수 있습니다.',429)
      await db.query(`UPDATE regular27.recipient_checks SET state='expired',verifier=NULL
        WHERE kind=$1 AND state IN ('queued','sending','sent','unknown')`,[kind])
      await db.query('INSERT INTO regular27.recipient_checks(version,kind) VALUES($1,$2)',params)
      return {ok:true}
    }
    const {rows:[item]}=await db.query(`SELECT id,verifier,attempts FROM regular27.recipient_checks
      WHERE version=$1 AND kind=$2 AND state IN ('sending','sent','unknown')
        AND expires_at>clock_timestamp() AND attempts<5 ORDER BY requested_at DESC LIMIT 1 FOR UPDATE`,params)
    if(!item)return failed('사용 가능한 인증번호가 없습니다. 발송 상태와 유효시간을 확인해 주세요.')
    const ok=timingSafeEqual(digest(String(item.id),code),Buffer.from(String(item.verifier),'hex'))
    if(!ok){
      await db.query(`UPDATE regular27.recipient_checks SET attempts=attempts+1,
          state=CASE WHEN attempts>=4 THEN 'expired' ELSE state END,
          verifier=CASE WHEN attempts>=4 THEN NULL ELSE verifier END WHERE id=$1`,[item.id])
      return failed(Number(item.attempts)>=4?'5회 오류로 만료됐습니다. 다시 요청해 주세요.':'인증번호가 일치하지 않습니다.')
    }
    const verified=await db.query(`UPDATE regular27.recipient_checks SET state='used',verifier=NULL
      WHERE id=$1 AND expires_at>clock_timestamp() RETURNING id`,[item.id])
    if(!verified.rows.length)return failed('인증번호가 만료됐습니다.')
    await db.query(`UPDATE regular27.alert_settings SET ${kind}_verified=true,
      ${kind}_since=clock_timestamp() WHERE singleton AND version=$1`,[version])
    return {ok:true}
  })
}

export type SendCode=(phone:string,id:string,code:string)=>Promise<{accepted:boolean}>

export async function sendNextCode(db:LedgerClient,send:SendCode){
  const job=await transaction(db,async()=>{
    const {rows:[s]}=await db.query(`SELECT version,registration_phone,error_phone,registration_verified,error_verified
      FROM regular27.alert_settings WHERE singleton FOR UPDATE`)
    if(!s)throw Error('NO_SETTINGS')
    await db.query(`UPDATE regular27.recipient_checks SET state='expired',verifier=NULL
      WHERE state IN ('queued','sending','sent','unknown') AND
        (version<>$1 OR coalesce(expires_at,requested_at+interval '2 minutes')<=clock_timestamp())`,[s.version])
    const {rows:[item]}=await db.query<{id:string;kind:'registration'|'error'}>(`SELECT id,kind
      FROM regular27.recipient_checks WHERE state='queued' AND version=$1 ORDER BY requested_at LIMIT 1 FOR UPDATE`,[s.version])
    if(!item)return null
    const phone=String(s[item.kind+'_phone'])
    if(!/^010\d{8}$/.test(phone)||s[item.kind+'_verified'])throw Error('INVALID_RECIPIENT')
    const code=String(randomInt(1000000)).padStart(6,'0')
    await db.query(`UPDATE regular27.recipient_checks SET state='sending',verifier=$2,
      expires_at=clock_timestamp()+interval '5 minutes' WHERE id=$1`,[item.id,digest(item.id,code).toString('hex')])
    return {phone,id:item.id,code}
  })
  if(!job)return 'empty'
  // No automatic resend on lost acknowledgement. Only the correct code can
  // enable the number, even if the response was lost after dispatch.
  let state='unknown'
  try {state=(await send(job.phone,job.id,job.code)).accepted?'sent':'unknown'} catch { /* never log a code */ }
  await db.query(`UPDATE regular27.recipient_checks SET state=$2 WHERE id=$1 AND state='sending'`,[job.id,state])
  return state
}

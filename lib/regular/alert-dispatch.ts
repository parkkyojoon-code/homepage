import {randomUUID} from 'node:crypto'
import type {LedgerClient} from '../daechion/ledger'
import {alertCandidates,type AlertCandidate} from './alert-candidates'

export type AlertInput={candidate:AlertCandidate;phone:string;receiptId:string}
export interface OperatorSender {
  ready:{registration:boolean;error:boolean}
  sendCode?:import('./recipient-verification').SendCode
  send(input:AlertInput):Promise<{accepted:boolean;messageId?:string}>
}

// Updating the heartbeat locks this single settings row until the reservation
// commits. Two replicas cannot select the same event or use a stale recipient.
async function reserve(db:LedgerClient,ready:OperatorSender['ready'],verification:boolean):Promise<'disabled'|'empty'|AlertInput>{
  const {rows:[s]}=await db.query<{
    registration_phone:string|null; error_phone:string|null
    registration_since:Date|null;error_since:Date|null
  }>(`UPDATE regular27.alert_settings SET worker_seen_at=now(),registration_ready=$1,error_ready=$2,verification_ready=$3
    WHERE singleton RETURNING
      CASE WHEN registration_verified THEN registration_phone END AS registration_phone,
      CASE WHEN error_verified THEN error_phone END AS error_phone,
      CASE WHEN registration_verified THEN registration_since END AS registration_since,
      CASE WHEN error_verified THEN error_since END AS error_since`,
    [ready.registration,ready.error,verification])
  if(!s)throw Error('ALERT_SETTINGS_MISSING')
  if(!s.registration_phone&&!s.error_phone)return 'disabled'
  const [candidate]=await alertCandidates(db,{
    registrationSince:ready.registration?s.registration_since:null,
    errorSince:ready.error?s.error_since:null
  },true)
  if(!candidate)return 'empty'
  const phone=candidate.kind==='registration'?s.registration_phone:s.error_phone
  if(!phone)throw Error('ALERT_NUMBER_MISSING')
  const receiptId=randomUUID()
  const {rows}=await db.query(`INSERT INTO regular27.alert_deliveries(registration_id,kind,stage,event_key,receipt_id,state)
    VALUES($1,$2,$3,$4,$5,'sending') ON CONFLICT(registration_id,kind,event_key) DO NOTHING RETURNING receipt_id`,
    [candidate.registrationId,candidate.kind,candidate.stage,candidate.eventKey,receiptId])
  return rows.length?{phone,receiptId,candidate}:'empty'
}

// Commit before contacting SOLAPI. Unknown results, including a lost DB
// acknowledgement, are never automatically resent to an operator.
export async function dispatchOneAlert(db:LedgerClient,provider:OperatorSender){
  await db.query('BEGIN')
  let job
  try {
    job=await reserve(db,provider.ready,!!provider.sendCode)
    await db.query('COMMIT')
  }catch(e){await db.query('ROLLBACK');throw e}
  if(typeof job==='string')return job
  let id:string|null=null
  try {
    const r=await provider.send(job)
    if(r.accepted && r.messageId && /^[a-zA-Z0-9_-]{1,120}$/.test(r.messageId))id=r.messageId
  } catch { /* delivery is unknown */ }
  const state=id?'accepted':'review'
  const {rows}=await db.query(`UPDATE regular27.alert_deliveries
    SET state=$1,message_id=$2,finished_at=now()
    WHERE receipt_id=$3 AND state='sending' RETURNING receipt_id`,[state,id,job.receiptId])
  if(rows.length!==1)throw Error('ALERT_RECEIPT_MISSING')
  return state
}

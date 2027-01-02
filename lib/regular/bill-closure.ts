import {randomUUID} from 'node:crypto'
import {automationTransaction as transaction} from '../daechion/automation-store'
import type {LedgerClient} from '../daechion/ledger'
import type {PaymentObservation,PaymentProvider} from '../daechion/payssam'
import {operonId,regularProductPattern} from './public'

// The old worker can keep polling normal bills while 013 is being applied.
export async function closureAvailable(db:LedgerClient) {
  const {rows:[row]}=await db.query("SELECT to_regclass('regular27.bill_closures') IS NOT NULL AS available")
  return row?.available===true
}

// Both the operator request and the worker's final write hold the same locks
// as admission. The network call must never hold these locks.
async function eligible(db:LedgerClient,id:string,billId:string) {
  if (!(await db.query('SELECT singleton FROM regular27.intake WHERE singleton AND roster_imported_at IS NOT NULL FOR UPDATE')).rows.length)
    return null
  const {rows:[bill]}=await db.query(`SELECT b.account
    FROM regular27.registrations r JOIN regular27.bills b ON b.registration_id=r.id
    JOIN regular27.students s ON s.student_key=r.student_key
    WHERE r.id=$1 AND b.bill_id=$2 AND r.source='web' AND r.state='reserved'
      AND NOT s.preexisting AND r.web_quote->>'productId' ~ $3
      AND r.section=r.web_quote->'section'
      AND coalesce(r.section->>'productId',$4)=r.web_quote->>'productId'
      AND b.phase='review' AND b.reason='destroyed' AND b.paid_at IS NULL
      AND b.checked_at IS NOT NULL AND b.next_check IS NULL AND b.check_token IS NULL
      AND r.paid_amount IS NULL AND r.paid_on IS NULL AND r.confirmed_at IS NULL
      AND EXISTS (SELECT 1 FROM regular27.requests a WHERE a.registration_id=r.id AND a.source='web')
      AND NOT EXISTS (SELECT 1 FROM regular27.lms_jobs l WHERE l.registration_id=r.id)
      AND NOT EXISTS (SELECT 1 FROM regular27.roster_jobs j WHERE j.registration_id=r.id)
    FOR UPDATE OF r,b`,[id,billId,regularProductPattern,operonId])
  return bill?.account
}

export async function requestBillClosure(db:LedgerClient,input:{
  registrationId:string;billId:string;requestKey:string;checkedBy:string;reason:string
}) {
  const {registrationId:id,billId,requestKey,checkedBy,reason}=input
  if (!await closureAvailable(db)) return false
  return transaction(db,async()=>{
    const account=await eligible(db,id,billId)
    const {rows:[previous]}=await db.query(`SELECT registration_id,bill_id,checked_by,reason
      FROM regular27.bill_closures WHERE request_key=$1`,[requestKey])
    if (previous) return previous.registration_id===id && previous.bill_id===billId &&
      previous.checked_by===checkedBy && previous.reason===reason
    if (!account) return false
    const {rows}=await db.query(`INSERT INTO regular27.bill_closures
      (request_key,registration_id,bill_id,checked_by,reason)
      VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING request_key`,
      [requestKey,id,billId,checkedBy,reason])
    return rows.length===1
  })
}

// A C is a cancellation of a payment. Only a second, independent D with no
// evidence of approval may release the slot, never a timeout or an old W.
export async function verifyNextBillClosure(db:LedgerClient,provider:PaymentProvider) {
  if (!await closureAvailable(db)) return 'empty'
  const token=randomUUID()
  const {rows:[job]}=await db.query(`WITH due AS (
      SELECT c.request_key,b.account FROM regular27.bill_closures c
      JOIN regular27.bills b ON b.registration_id=c.registration_id AND b.bill_id=c.bill_id
      WHERE c.state='queued' AND (c.lease_until IS NULL OR c.lease_until<=now())
      ORDER BY c.requested_at,c.request_key LIMIT 1 FOR UPDATE OF c SKIP LOCKED
    )
    UPDATE regular27.bill_closures c SET check_token=$1,lease_until=now()+interval '1 minute'
    FROM due WHERE c.request_key=due.request_key
    RETURNING c.request_key,c.registration_id,c.bill_id,due.account,
      c.requested_at>now()-interval '15 minutes' AS recent`,[token])
  if (!job) return 'empty'
  const id=String(job.registration_id), billId=String(job.bill_id)
  let result:PaymentObservation={state:'UNKNOWN'}
  if (job.recent && provider.accountId && job.account===provider.accountId) {
    try { result=await provider.read(billId,{verifyDestroyed:true}) }
    catch { /* Another attempt requires a fresh operator confirmation. */ }
  }
  const observation=result
  return transaction(db,async()=>{
    const account=await eligible(db,id,billId)
    const {rows:[current]}=await db.query(`SELECT requested_at>now()-interval '15 minutes' AS recent
      FROM regular27.bill_closures WHERE request_key=$1 AND registration_id=$2 AND bill_id=$3
      AND state='queued' AND check_token=$4 AND lease_until>now() FOR UPDATE`,[job.request_key,id,billId,token])
    if(!current)return 'stale'
    let outcome:'blocked'|'retry'|'closed'='blocked'
    if (account && account===job.account) {
      if (observation.state==='UNKNOWN') outcome='retry'
      else if (observation.state==='D' && observation.billId===billId &&
          observation.unpaidDestroyed===true && observation.paidAt===null && observation.amountWon===null) {
        outcome=current.recent ? 'closed' : 'retry'
      }
    }
    if (outcome==='closed') {
      const {rows}=await db.query(`UPDATE regular27.registrations SET state='closed'
        WHERE id=$1 AND source='web' AND state='reserved' RETURNING id`,[id])
      if(rows.length!==1)throw Error('REGULAR_CLOSURE_CONFLICT')
    }
    const waiting=outcome==='blocked' && account===job.account && observation.state==='W'
      && observation.billId===billId && observation.amountWon===null && observation.paidAt===null
      && observation.unpaidWaiting!==false
      && (await db.query("SELECT to_regclass('regular27.bill_actions') IS NOT NULL AS present")).rows[0].present===true
    const {rows}=await db.query(`UPDATE regular27.bill_closures
      SET state=$3,finished_at=now(),check_token=NULL,lease_until=NULL
      WHERE request_key=$1 AND check_token=$2 AND state='queued' RETURNING request_key`,
      [job.request_key,token,waiting?'blocked_unpaid':outcome])
    if(rows.length!==1)throw Error('REGULAR_CLOSURE_CONFLICT')
    return outcome
  })
}

import { randomBytes, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { LedgerClient } from '../daechion/ledger'
import { automationTransaction as transaction } from '../daechion/automation-store'
import type { BillingProvider, BillSendJob, PaymentObservation, PaymentProvider } from '../daechion/payssam'
import { confirmWeb, type WebQuote } from './policy'
import { confirmRegistration, decidePayment } from './payment'
import { isRegularProductId, operon, operonId, regularProductPattern } from './public'
import { enqueueLms } from './lms-store'
export { verifyNextBillClosure } from './bill-closure'

const one = z.strictObject({studentKey:z.string().regex(/^R27-[0-9]{3,10}$/),registrationId:z.uuidv4().optional()})
const batch = z.strictObject({from:z.iso.datetime({offset:true})})
const pollAll = z.strictObject({all:z.literal(true)})
const account = z.string().trim().min(1).max(100)
type Target = z.infer<typeof one>
type Row = Record<string,unknown>

// Never share the YYYY... legacy or 9... Process 2 number space. Do not convert to Number.
function allocateId() {
  return '8' + (randomBytes(8).readBigUInt64BE() % (10n ** 19n)).toString().padStart(19,'0')
}

// Rebuild the saved offer from trusted registration columns. Never charge today's
// price or redirect the bill to an edited profile after a student confirms.
export function frozenJob(r:Row, billId:string): BillSendJob | null {
  try {
    const {consentAt, ...saved} = r.web_quote as WebQuote & {consentAt:string}
    if (!isRegularProductId(saved.productId) || !z.iso.datetime().safeParse(consentAt).success || r.preexisting ||
        !r.has_request || !z.uuidv4().safeParse(saved.revision).success) return null
    const quote = confirmWeb({
      productId:saved.productId, year:2027, visible:true, revision:saved.revision,
      onlineTuition:Number(r.tuition), offlineTuition:Number(r.tuition),
      textbookFee:Number(r.textbook_fee), sections:[r.section as WebQuote['section']],
    }, {
      classId:r.class_id, student:{name:r.name, studentPhone:r.student_phone, guardianPhone:r.guardian_phone},
      payerPhone:saved.payerPhone, noticePhone:saved.noticePhone,
    }, saved.snapshot)
    if (!isDeepStrictEqual(quote,saved) || quote.mode !== r.mode || !quote.section.tenantId ||
        (quote.section.mode === 'offline' && !quote.section.lectureIds?.length)) return null
    // Only original Operon orders can predate the product identity in the section.
    if ((quote.section.productId ?? operonId) !== quote.productId) return null
    const mode = quote.mode === 'online' ? '온라인' : '현강'
    return {billId, amountWon:quote.total, recipientName:quote.student.name,
      recipientPhone:quote.payerPhone, productName:(quote.section.productName ?? operon.name) + ' ' + mode + ' 첫 달 수강료 및 교재비'}
  } catch {return null}
}

export async function sendNextBill(db:LedgerClient, provider:BillingProvider, scope:Target | z.infer<typeof batch>,
  requireGate=false) {
  const target = z.union([one,batch]).parse(scope)
  const accountId = account.parse(provider.accountId)
  const job = await transaction(db, async () => {
    // Same lock order as onsite confirmation. A queued website application can
    // switch to onsite until this transaction commits, never after it.
    const ready = await db.query('SELECT singleton FROM regular27.intake WHERE singleton AND roster_imported_at IS NOT NULL FOR UPDATE')
    if (!ready.rows.length) throw Error('REGULAR_NOT_READY')
    const gated=requireGate || (await db.query("SELECT to_regclass('regular27.lms_bill_ready') IS NOT NULL AS present")).rows[0].present===true
    // During a rolling upgrade an older schema has no way to reapprove an
    // expired order. In that case fail closed after the same 24-hour window.
    const guarded=gated && (await db.query("SELECT to_regclass('regular27.billing_guard') IS NOT NULL AS present")).rows[0].present===true
    const skipped:string[]=[]
    let row:Row
    for (;;) {
      const {rows:[candidate]} = await db.query(`SELECT r.*,s.name,s.student_phone,s.guardian_phone,s.preexisting,
        EXISTS(SELECT 1 FROM regular27.requests a WHERE a.registration_id=r.id AND a.source='web') AS has_request
      FROM regular27.registrations r JOIN regular27.students s USING(student_key)
      WHERE r.state='waiting' AND r.source='web' AND (r.web_quote->>'productId') ~ $1
        AND (($2::text IS NOT NULL AND r.student_key=$2) OR r.created_at >= $3::timestamptz)
        AND ($4::uuid IS NULL OR r.id=$4)
        AND NOT (r.id=ANY($5::uuid[]))
        ${guarded ? '' : "AND r.created_at>statement_timestamp()-interval '24 hours'"}
        ${gated ? 'AND EXISTS(SELECT FROM regular27.lms_bill_ready ok WHERE ok.registration_id=r.id)' : ''}
        AND NOT EXISTS(SELECT 1 FROM regular27.bills b WHERE b.registration_id=r.id)
      ORDER BY r.created_at,r.id LIMIT 1 FOR UPDATE OF r SKIP LOCKED`,
      [regularProductPattern,'studentKey' in target ? target.studentKey : null,'from' in target ? target.from : null,
        'registrationId' in target ? target.registrationId : null,skipped])
      if (!candidate) return null
      if (!gated) {row=candidate;break}
      // Process 2 reserves login numbers under the same advisory keys. Never
      // wait on another order while holding the shared intake lock. Re-read
      // after acquiring both keys so a just-committed claim is also visible.
      let busy=false
      for (const phone of [candidate.student_phone,candidate.guardian_phone].filter(Boolean).sort()) {
        const lock=await db.query('SELECT pg_try_advisory_xact_lock(61131,hashtext($1)) AS ok',[phone])
        if (!lock.rows[0]?.ok) {busy=true;break}
      }
      if (!busy && (await db.query('SELECT FROM regular27.lms_bill_ready WHERE registration_id=$1',[candidate.id])).rows.length) {
        row=candidate
        break
      }
      skipped.push(String(candidate.id))
    }
    const billId = allocateId()
    const payload = frozenJob(row,billId)
    const reason = !payload ? 'quote' : null
    await db.query("UPDATE regular27.registrations SET state='reserved' WHERE id=$1 AND state='waiting'",[row.id])
    // A process crash after commit can only schedule an inquiry. No other worker
    // may claim this registration for send, even if the network result is lost.
    await db.query(`INSERT INTO regular27.bills(registration_id,account,bill_id,phase,reason,next_check)
      VALUES ($1,$2,$3,$4,$5,CASE WHEN $4='sending' THEN now()+interval '1 minute' END)`,
      [row.id,accountId,billId,reason ? 'review' : 'sending',reason])
    return payload ? {id:row.id,payload} : 'review' as const
  })
  if (job === null) return 'empty'
  if (job === 'review') return 'review'
  let sent = false
  try {sent = (await provider.send(job.payload)) === 'SENT'} catch { /* unknown, never resend */ }
  const {rows} = await db.query(`UPDATE regular27.bills SET
    phase=CASE WHEN $4 THEN 'waiting' ELSE 'uncertain' END,
    reason=CASE WHEN $4 THEN NULL ELSE 'send_unknown' END,
    sent_at=CASE WHEN $4 THEN now() END, next_check=now()+interval '10 seconds'
    WHERE registration_id=$1 AND account=$2 AND bill_id=$3 AND phase='sending' AND check_token IS NULL
    RETURNING phase`,[job.id,accountId,job.payload.billId,sent])
  return rows.length ? (sent ? 'sent' : 'uncertain') : 'stale'
}

export async function pollNextPayment(db:LedgerClient, provider:PaymentProvider, scope:Target | z.infer<typeof pollAll>) {
  const target = z.union([one,pollAll]).parse(scope)
  const accountId = account.parse(provider.accountId)
  const token = randomUUID()
  const {rows:[bill]} = await db.query(`WITH due AS (
    SELECT b.registration_id,r.web_quote->>'productId' AS product_id
    FROM regular27.bills b JOIN regular27.registrations r ON r.id=b.registration_id
    WHERE ((b.next_check<=now() AND b.phase IN ('waiting','uncertain','sending'))
      OR (b.phase='review' AND b.reason='time' AND b.read_failures<4
        AND b.checked_at<=now()-interval '1 minute')) AND b.paid_at IS NULL
      AND r.source='web' AND r.state='reserved' AND (r.web_quote->>'productId') ~ $1
      AND ($2::text IS NULL OR r.student_key=$2)
      AND ($4::uuid IS NULL OR r.id=$4)
    ORDER BY coalesce(b.next_check,b.checked_at+interval '1 minute'),b.registration_id LIMIT 1 FOR UPDATE OF b SKIP LOCKED
    )
    UPDATE regular27.bills b SET check_token=$3,
      next_check=CASE WHEN phase<>'review' THEN now()+interval '1 minute' END,
      checked_at=CASE WHEN phase='review' THEN now() ELSE checked_at END,
      phase=CASE WHEN phase='sending' THEN 'uncertain' ELSE phase END
    FROM due WHERE b.registration_id=due.registration_id RETURNING b.registration_id,b.bill_id,b.account,due.product_id`,
    [regularProductPattern,'studentKey' in target ? target.studentKey : null,token,
      'registrationId' in target ? target.registrationId : null])
  if (!bill) return 'empty'
  // A temporary account misconfiguration must not query an unrelated merchant.
  let obs: PaymentObservation = {state:'UNKNOWN'}
  if (bill.account === accountId) {
    try {obs = await provider.read(String(bill.bill_id),{verifyDestroyed:true})} catch { /* transient lookup failure */ }
  }
  const now = Date.now()
  return transaction(db,async () => {
    const {rows:[r]} = await db.query(`SELECT b.registration_id,b.bill_id,b.reserved_at,b.read_failures,b.phase,
        r.tuition+r.textbook_fee AS total,r.section,
        r.section=r.web_quote->'section' AND coalesce(r.section->>'productId',$6)=$5 AS section_matches
      FROM regular27.bills b JOIN regular27.registrations r ON r.id=b.registration_id
      WHERE b.registration_id=$1 AND b.bill_id=$2 AND b.account=$3 AND b.check_token=$4
        AND b.paid_at IS NULL AND (b.phase IN ('waiting','uncertain') OR (b.phase='review' AND b.reason='time'))
        AND r.state='reserved' AND r.source='web' AND r.web_quote->>'productId'=$5
      FOR UPDATE OF b,r`,[bill.registration_id,bill.bill_id,bill.account,token,bill.product_id,operonId])
    if (!r) return 'stale'
    const decision = r.section_matches
      ? decidePayment(obs,{bill_id:r.bill_id,total:r.total,reserved_at:r.reserved_at},now)
      : { state:'review', reason:'quote' } as const
    let phase:string, reason:string|null=null, failures=0, delay:number|null=null
    if (decision.state === 'paid') {
      await confirmRegistration(db,String(r.registration_id),decision,now)
      await enqueueLms(db,String(r.registration_id),r.section)
      phase='paid'
    } else if (r.phase==='review' && decision.state!=='review') {
      // Once an approval was seen, a W or an unknown response cannot
      // release the slot. Retry the same ID without ever sending again.
      phase='review'
      reason='time'
      failures=Number(r.read_failures)+1
    } else if (decision.state === 'review') {
      phase='review'
      reason=r.phase==='review' && decision.reason==='destroyed' ? 'amount' : decision.reason
      if (reason==='time') failures=r.phase==='review' ? Number(r.read_failures)+1 : 1
    } else if (decision.state === 'waiting') {
      phase='waiting'
      const age = now - new Date(r.reserved_at as string).getTime()
      delay = age < 3600000 ? 30 : age < 86400000 ? 300 : 3600
    } else {
      phase='uncertain'
      failures=Number(r.read_failures)+1
      reason=bill.account!==accountId ? 'account' : 'read_failed'
      delay=Math.min(600,15 * 2 ** Math.min(6,failures-1))
    }
    const result = await db.query(`UPDATE regular27.bills SET phase=$3,reason=$4,read_failures=$5,
      checked_at=now(),check_token=NULL,next_check=now()+$6::integer * interval '1 second',
      paid_at=$7
      WHERE registration_id=$1 AND check_token=$2 RETURNING registration_id`,
      [r.registration_id,token,phase,reason,failures,delay,decision.state === 'paid' ? decision.approvedAt : null])
    if (!result.rows.length) throw Error('REGULAR_PAYMENT_CONFLICT')
    return phase
  })
}

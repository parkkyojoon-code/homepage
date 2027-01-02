import type { LedgerClient } from '../daechion/ledger'
import { approvalTimestamp, type PaymentObservation } from '../daechion/payssam'
import { isRegularProductId, operonId, regularProductPattern } from './public'
import { closureAvailable } from './bill-closure'

const reviewText = {
  quote: '신청 정보 또는 금액이 일치하지 않아 발송을 보류했습니다.',
  account: '발송 당시의 결제선생 사업장 설정을 확인해 주세요.',
  reference: '조회한 청구번호가 다릅니다. 결제선생 내역을 대조해 주세요.',
  cancelled: '결제 취소 내역입니다. 미납 파기와 구분하여 기존 수납·환불 내역을 대조해 주세요.',
  destroyed: '청구서가 파기되었습니다. 수납 내역을 확인해 주세요.',
  amount: '승인 금액과 신청 금액이 다릅니다.',
  time: '승인 시각이 누락되었거나 맞지 않습니다. 같은 청구번호로 자동 재확인 후에도 계속 표시되면 결제선생 수납 내역과 대조해 주세요.',
  read_failed: '결제선생 조회가 지연되고 있습니다. 같은 번호로 다시 조회합니다.',
  send_unknown: '발송 응답을 확인하지 못했습니다. 재발송 없이 같은 번호로 조회합니다.',
}
type Reason = keyof typeof reviewText
type Decision = { state: 'retry' | 'waiting' } | { state: 'review'; reason: Reason }
  | { state: 'paid'; approvedAt: string; amount: number }

export function decidePayment(obs: PaymentObservation, bill: {bill_id: unknown; reserved_at: unknown; total: unknown},
  now: number): Decision {
  if (obs.state === 'UNKNOWN') return {state:'retry'}
  if (obs.billId !== bill.bill_id) return {state:'review', reason:'reference'}
  if (obs.state === 'W') return {state:'waiting'}
  if (obs.state === 'D' && obs.unpaidDestroyed===false) return {state:'review', reason:'amount'}
  if (obs.state === 'C' || obs.state === 'D')
    return {state:'review', reason:obs.state === 'C' ? 'cancelled' : 'destroyed'}
  if (obs.state !== 'F') return {state:'retry'}
  if (!obs.amountWon || obs.amountWon !== bill.total) return {state:'review', reason:'amount'}
  const approvedAt = approvalTimestamp(obs.paidAt)
  const paid = Date.parse(approvedAt ?? '')
  const start = new Date(bill.reserved_at as string).getTime()
  // The V1 approval time may have second precision, while reservation has milliseconds.
  if (!approvedAt || !Number.isFinite(start) || !Number.isFinite(paid) ||
      paid > now + 60000 || paid < Math.floor(start / 1000) * 1000)
    return {state:'review', reason:'time'}
  return {state:'paid', approvedAt, amount:obs.amountWon}
}

// Called inside the transaction that also checks the bill identity and records its paid_at.
// The first month's roster entry must be committed together with the approval.
export async function confirmRegistration(db: LedgerClient, id: string, decision: Extract<Decision,{state:'paid'}>, now: number) {
  const paidOn = new Date(Date.parse(decision.approvedAt) + 9 * 3600000).toISOString().slice(0,10)
  const {rows} = await db.query(`UPDATE regular27.registrations SET state='confirmed',paid_amount=$2,
    paid_on=$3,month=$4,confirmed_at=$5 WHERE id=$1 AND source='web' AND state='reserved'
      AND tuition+textbook_fee=$2 RETURNING id`,
    [id,decision.amount,paidOn,paidOn.slice(0,7),new Date(now).toISOString()])
  if (rows.length !== 1) throw Error('REGULAR_PAYMENT_CONFLICT')
  await db.query('INSERT INTO regular27.roster_jobs(registration_id) VALUES($1)',[id])
}

type Status = 'queued'|'sending'|'uncertain'|'waiting'|'review'|'paid'|'closed'
function status(row: Record<string, unknown>): Status {
  if (row.state==='closed') return 'closed'
  if (row.state === 'confirmed' && row.paid_at) return 'paid'
  if (row.state === 'waiting' && !row.bill_id) return 'queued'
  if (row.reason === 'account' || Number(row.read_failures) >= 3) return 'review'
  if (row.state === 'reserved' && ['sending','waiting','uncertain'].includes(String(row.phase))) {
    if (row.phase === 'sending' && row.overdue) return 'uncertain'
    return row.phase as Status
  }
  return 'review'
}

const statusColumns = `r.state, b.bill_id, b.paid_at, b.phase, b.reason, b.read_failures,
  b.reserved_at < now()-interval '1 minute' AS overdue`

// Old preview databases have no guard yet. Do not turn an acknowledged
// operator hold into an apparent "still sending" or a worker outage.
async function waitingHolds(db:LedgerClient,ids:string[]) {
  const holds=new Map<string,string>()
  if (ids.length && (await db.query("SELECT to_regclass('regular27.billing_guard') IS NOT NULL AS present")).rows[0].present) {
    const {rows}=await db.query(`SELECT g.registration_id,coalesce(g.reason,c.issue) AS reason
      FROM regular27.billing_guard g LEFT JOIN regular27.lms_bill_checks c USING(registration_id,binding)
      WHERE g.registration_id=ANY($1::uuid[]) AND (g.reason IS NOT NULL OR c.issue='identity')`,[ids])
    for(const r of rows)holds.set(String(r.registration_id),r.reason==='paused' ?
      '담당자가 청구를 보류했습니다.' : r.reason==='identity' ?
      '청구 전 대치온 학생 정보 대조가 필요합니다. 오타가 있다면 신청을 종결하고 본인 확인 후 정정해 주세요.' :
      '접수 후 24시간이 지났거나 정보가 바뀌어 발송 전 확인이 필요합니다.')
  }
  return holds
}

export async function billingBoard(db: LedgerClient) {
  const {rows} = await db.query(`SELECT ${statusColumns}, r.id, r.student_key,
      CASE WHEN r.state='closed' THEN coalesce(r.web_quote->'student'->>'name',s.name) ELSE s.name END AS name,
      r.class_label,b.checked_at,
      CASE WHEN r.state='waiting' AND b.bill_id IS NULL THEN r.created_at
        WHEN r.state='reserved' AND b.phase IN ('sending','waiting','uncertain') THEN
          LEAST(b.next_check,CASE WHEN b.check_token IS NOT NULL THEN
            COALESCE(b.checked_at,b.reserved_at)+CASE
              WHEN b.checked_at IS NULL THEN interval '1 minute'
              WHEN b.read_failures>0 THEN interval '10 minutes'
              WHEN b.checked_at-b.reserved_at<interval '1 hour' THEN interval '30 seconds'
              WHEN b.checked_at-b.reserved_at<interval '1 day' THEN interval '5 minutes'
              ELSE interval '1 hour' END
          END)
      END <= now()-interval '15 minutes' AS delayed,
      r.tuition+r.textbook_fee AS total, right(r.web_quote->>'payerPhone',4) AS suffix, r.paid_on::text AS paid_on
    FROM regular27.registrations r JOIN regular27.students s USING(student_key)
    LEFT JOIN regular27.bills b ON b.registration_id=r.id
    WHERE r.source='web' AND (r.web_quote->>'productId') ~ $1 ORDER BY r.created_at DESC,r.id`, [regularProductPattern])
  const closures=new Map<string,string>()
  const holds=await waitingHolds(db,rows.filter(r=>r.state==='waiting').map(r=>String(r.id)))
  const destroyed=rows.filter(r=>r.state==='reserved' && r.phase==='review' && r.reason==='destroyed' && r.checked_at && !r.paid_at)
  if (destroyed.length && await closureAvailable(db)) {
    for (const r of destroyed) closures.set(String(r.id),'available')
    const {rows:history}=await db.query(`SELECT DISTINCT ON (registration_id) registration_id,state
      FROM regular27.bill_closures WHERE registration_id=ANY($1::uuid[])
      ORDER BY registration_id,(state<>'retry') DESC,requested_at DESC`,[[...closures.keys()]])
    for (const row of history) closures.set(String(row.registration_id),
      row.state==='blocked_unpaid' ? 'blocked' : String(row.state))
  }
  return rows.map(row => {
    const held = holds.get(String(row.id))
    const current = held ? 'review' : status(row)
    const closure=closures.get(String(row.id))
    // Alert staff when a worker missed its deadline. Never change the receipt,
    // issue another bill or treat an ordinary unpaid bill as a failed payment.
    const delay = row.delayed && current!=='review' && current!=='paid'
      ? current==='queued'
        ? '접수 후 15분 이상 청구가 시작되지 않았습니다. 자동 발송 설정과 접수 시각을 확인해 주세요.'
        : '결제 조회 예정 시각이 15분 이상 지났습니다. 재청구하지 말고 결제선생 내역과 조회 작업을 확인해 주세요.'
      : null
    const issue = row.reason==='quote' && row.checked_at
      ? '청구 당시의 상품과 현재 신청 기록이 다릅니다. 결제선생 수납 내역과 신청 강의를 대조해 주세요.'
      : reviewText[row.reason as Reason] ??
      (current === 'review' ? '기존 청구 이력을 대조해 주세요.' : current === 'uncertain' ? reviewText.send_unknown : null)
    return {studentKey:row.student_key, studentName:row.name, classLabel:row.class_label, total:row.total,
      registrationId:row.id, payerLast4:/^\d{4}$/.test(String(row.suffix)) ? row.suffix : '미확인',
      billId:row.reason==='quote' && !row.checked_at ? null : row.bill_id,
      status:current, issue:current==='closed'?null:held ?? delay ?? issue, ...(closure ? {closure} : {}),
      ...(delay?{delayed:true}:{}), paidOn:row.paid_on}
  })
}

// Only disclose a coarse result to the browser that submitted this exact quote.
export async function readReceiptStatus(db: LedgerClient, key: string, snapshot: string, productId: string = operonId) {
  if (!isRegularProductId(productId) || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(key) ||
      !/^[a-f0-9]{64}$/.test(snapshot)) return null
  const {rows:[row]} = await db.query(`SELECT ${statusColumns}, r.source,r.id
    FROM regular27.requests a JOIN regular27.registrations r ON r.id=a.registration_id
    LEFT JOIN regular27.bills b ON b.registration_id=r.id
    WHERE a.request_key=$1 AND a.source='web' AND r.web_quote->>'snapshot'=$2
      AND r.web_quote->>'productId'=$3`,[key,snapshot,productId])
  if (!row) return null
  if (row.source === 'onsite') return 'onsite' as const
  const state = status(row)
  if (state==='queued' && (await waitingHolds(db,[String(row.id)])).size) return 'review' as const
  if (state === 'queued' || state === 'sending' || state === 'uncertain') return 'processing' as const
  return state
}

import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { LedgerClient } from '../daechion/ledger'
import { solapiAuth } from './alimtalk'

type Credentials = { apiKey:string; apiSecret:string }
type Receipt = { receipt_id:string; channel:string; message_id:string; accepted_at:Date|string }
type Result = 'pending'|'delivered'|'failed'
const status = z.object({
  messageId:z.string(), type:z.literal('ATA'), replacement:z.literal(false),
  customFields:z.object({pkjmathReceiptId:z.string()}),
  status:z.literal('COMPLETE'), statusCode:z.string().regex(/^\d{4}$/),
})

// Only read the status of this one ATA. The API also returns private text and
// phone numbers, so never return the response or errors to a logger or the DB.
async function inspect(job:Receipt, credentials:Credentials, request:typeof fetch):Promise<Result|'denied'> {
  if(!/^[A-Za-z0-9_-]{1,120}$/.test(job.message_id) ||
     !/^[^\s,]+$/.test(credentials.apiKey ?? '') || !/^\S+$/.test(credentials.apiSecret ?? ''))return 'pending'
  try {
    const url = new URL('https://api.solapi.com/messages/v4/list')
    url.search = new URLSearchParams({criteria:'messageId',cond:'eq',value:job.message_id,limit:'1'}).toString()
    const response = await request(url.toString(), {
      method:'GET', cache:'no-store', redirect:'error', signal:AbortSignal.timeout(8000),
      headers:{Authorization:solapiAuth(credentials)},
    })
    if(response.status===401||response.status===403)return 'denied'
    if(!response.ok)return 'pending'
    const list = (await response.json())?.messageList
    if(!list || Object.keys(list).length!==1 || !Object.hasOwn(list,job.message_id))return 'pending'
    const match = status.safeParse(list[job.message_id])
    if(!match.success || match.data.messageId!==job.message_id ||
       match.data.customFields.pkjmathReceiptId!==job.receipt_id)return 'pending'
    const code = match.data.statusCode
    if(code==='4000')return 'delivered'
    // 2000 and 3000 describe intermediate acceptance, even on an
    // inconsistent COMPLETE response. Unknown codes require review.
    if(/^[123]\d{3}$/.test(code) && code!=='2000' && code!=='3000')return 'failed'
  } catch { /* Lookup failure cannot prove that the original message failed. */ }
  return 'pending'
}

// One claim per invocation. A crashed checker can repeat a GET after a minute.
// Its stale result cannot overwrite a more recent claim or a final result.
export async function checkNextDelivery(db:LedgerClient, credentials:Credentials, request:typeof fetch=fetch) {
  const lease=randomUUID()
  const {rows:[job]}=await db.query<Receipt>(`WITH due AS (
    SELECT a.channel,a.receipt_id,a.message_id,a.accepted_at
    FROM regular27.delivery_receipts a
    LEFT JOIN regular27.delivery_checks c USING(channel,receipt_id)
    WHERE (c.receipt_id IS NULL AND a.accepted_at<=now()-interval '10 seconds')
       OR (c.result='pending' AND c.next_try<=now())
    ORDER BY coalesce(c.next_try,a.accepted_at),a.channel,a.receipt_id LIMIT 1
  ), claimed AS (
    INSERT INTO regular27.delivery_checks AS t (channel,receipt_id,lease,next_try)
    SELECT channel,receipt_id,$1,now()+interval '1 minute' FROM due WHERE true
    ON CONFLICT(channel,receipt_id) DO UPDATE SET lease=$1,next_try=now()+interval '1 minute'
    WHERE t.result='pending' AND t.next_try<=now()
    RETURNING channel,receipt_id
  ) SELECT d.* FROM due d JOIN claimed USING(channel,receipt_id)`,[lease])

  // A separate heartbeat catches a broken delivery check even while the
  // template inspection and operator sender continue to run normally.
  let outcome:'empty'|'stale'|'timeout'|Result='empty'
  if(job){
    const observed=await inspect(job,credentials,request)
    const result=observed==='denied'?'pending':observed
    const {rows:[row]}=await db.query<{late:boolean}>(`UPDATE regular27.delivery_checks
      SET lease=NULL,result=$4,checked_at=now(),next_try=CASE
        WHEN $4<>'pending' OR now()>=$5::timestamptz+interval '48 hours' THEN NULL
        WHEN now()>=$5::timestamptz+interval '1 hour' THEN now()+interval '1 hour'
        WHEN now()>=$5::timestamptz+interval '15 minutes' THEN now()+interval '5 minutes'
        WHEN now()>=$5::timestamptz+interval '2 minutes' THEN now()+interval '1 minute'
        ELSE now()+interval '20 seconds' END
      WHERE channel=$1 AND receipt_id=$2 AND lease=$3 AND result='pending'
      RETURNING now()>=$5::timestamptz+interval '15 minutes' AS late`,
      [job.channel,job.receipt_id,lease,result,job.accepted_at])
    outcome=!row?'stale':result==='pending' && row.late?'timeout':result
    if(row && observed!=='pending')
      await db.query('UPDATE regular27.delivery_monitor SET lookup_denied=$1 WHERE singleton',[observed==='denied'])
  }
  await db.query(`UPDATE regular27.delivery_monitor SET seen_at=now()
    WHERE singleton AND (seen_at IS NULL OR seen_at<=now()-interval '20 seconds')`)
  return outcome
}

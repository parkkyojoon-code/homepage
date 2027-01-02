import {createHash, randomBytes, randomUUID} from 'node:crypto'
import {automationTransaction as transaction} from '../daechion/automation-store'
import type {LedgerClient} from '../daechion/ledger'
import {welcomeFields,type AlimtalkProvider} from './alimtalk'
import {safeNotionUrl} from './welcome-links'
import {operon} from './public'
import {parseStudent} from './policy'
import {rosterVersion} from './welcome-readiness'
import {noticePhoneSql} from './notice-recipient'

type Recipient = {name:string;studentPhone:string}
type Delivery = Recipient & {noticePhone:string}
type Settings = {sheetId:string}
type Outcome = 'empty'|'accepted'|'review'|'cancelled'
const digest=(value:string)=>createHash('sha256').update(value).digest('base64url')
function recipientHash(receipt:string,student:Delivery) {
  // Retain the existing digest for pending links sent to the student.
  const parts=[receipt,student.name,student.studentPhone]
  if (student.noticePhone!==student.studentPhone) parts.push(student.noticePhone)
  return digest(JSON.stringify(parts))
}

// Only first registrations with a link already issued, still eligible, and
// never bound. A manual suspension, admin replacement or phone correction
// must also take effect between the request, dispatch and first link open.
const eligible=`FROM regular27.discord_links d
  JOIN regular27.discord_eligible e USING(registration_id)
  JOIN regular27.students s USING(student_key)
  JOIN regular27.registrations r ON r.id=e.registration_id
  WHERE d.state='issued' AND d.discord_id IS NULL AND d.token_hash IS NOT NULL
    AND ${noticePhoneSql} ~ '^010[0-9]{8}$'`

// No provider credentials, outbound network call or per-student result on the
// web path. The student_phone and registration.student_key constraints are unique.
export async function requestDiscordReissue(db:LedgerClient,settings:Settings,input:Recipient):Promise<void> {
  const student=parseStudent(input)
  await rosterVersion(db,settings.sheetId)
  await transaction(db,async()=>{
    const {rows:[link]}=await db.query(`SELECT d.registration_id,d.generation,${noticePhoneSql} AS notice_phone ${eligible}
      AND s.name=$1 AND s.student_phone=$2
      FOR UPDATE OF d SKIP LOCKED`,[student.name,student.studentPhone])
    if (!link) return
    const receipt=randomUUID()
    // Separate statement after acquiring the link lock so a concurrent commit
    // is included in the daily count. The rolling cooldown crosses midnight.
    await db.query(`INSERT INTO regular27.discord_reissues
        (receipt_id,registration_id,generation,recipient_hash,state,requested_at)
      SELECT $1,$2,$3,$4,'queued',now()
      WHERE NOT EXISTS (SELECT 1 FROM regular27.welcome_messages
        WHERE registration_id=$2 AND state='sending' AND reserved_at>now()-interval '2 minutes')
      AND NOT EXISTS (SELECT 1 FROM regular27.discord_reissues WHERE registration_id=$2
        AND (requested_at>now()-interval '5 minutes'
          OR (state='sending' AND reserved_at>now()-interval '2 minutes')))
      AND (SELECT count(*) FROM regular27.discord_reissues WHERE registration_id=$2
        AND requested_at >= date_trunc('day',now() AT TIME ZONE 'Asia/Seoul') AT TIME ZONE 'Asia/Seoul') < 3`,
    [receipt,link.registration_id,link.generation,
      recipientHash(receipt,{...student,noticePhone:String(link.notice_phone)})])
  })
}

// Lock the same parent link as confirmation and admin reissue before updating
// any candidate. Never deliver a queued message to a newly edited number.
async function recipient(db:LedgerClient,receipt:string) {
  const {rows:[row]}=await db.query<Delivery & {registration_id:string;recipient_hash:string;product_name:string|null}>(`
    SELECT d.registration_id,s.name,s.student_phone AS "studentPhone",${noticePhoneSql} AS "noticePhone",q.recipient_hash,
      r.section->>'productName' AS product_name
    FROM regular27.discord_reissues q JOIN regular27.discord_links d USING(registration_id,generation)
    JOIN regular27.discord_eligible e USING(registration_id)
    JOIN regular27.students s USING(student_key)
    JOIN regular27.registrations r ON r.id=e.registration_id
    WHERE q.receipt_id=$1 AND d.state='issued' AND d.discord_id IS NULL AND d.token_hash IS NOT NULL
      AND ${noticePhoneSql} ~ '^010[0-9]{8}$'
    FOR UPDATE OF d`,[receipt])
  return row && row.recipient_hash===recipientHash(receipt,row) ? row : null
}

async function claim(db:LedgerClient,notionUrl?:string) {
  const {rows:[job]}=await db.query<{receipt_id:string}>(`SELECT q.receipt_id
    FROM regular27.discord_reissues q JOIN regular27.discord_links d USING(registration_id)
    WHERE q.state='queued' ORDER BY q.requested_at,q.receipt_id LIMIT 1 FOR UPDATE OF d SKIP LOCKED`)
  if (!job) return null
  const receiptId=job.receipt_id
  const target=await recipient(db,receiptId)
  const {rows}=await db.query(`UPDATE regular27.discord_reissues SET state='sending',
    reserved_at=now(),expires_at=now()+interval '48 hours'
    WHERE receipt_id=$1 AND state='queued' AND requested_at>now()-interval '5 minutes' AND $2
    RETURNING receipt_id`,[receiptId,!!target])
  if (!target || !rows.length) {
    await db.query(`UPDATE regular27.discord_reissues SET state='cancelled',finished_at=now()
      WHERE receipt_id=$1 AND state='queued'`,[receiptId])
    return 'cancelled'
  }
  const courseName=target.product_name ?? operon.name
  const basic={receiptId,phone:target.noticePhone}
  // The parent link is locked. An earlier full replacement without a final
  // outcome cannot authorize a second full send. Old schemas are link-only.
  if((await db.query("SELECT to_regclass('regular27.welcome_recovery') IS NOT NULL AS ready")).rows[0].ready){
    const {rows:[need]}=await db.query<{mode:string;label:string}>(`SELECT r.mode,r.class_label AS label
      FROM regular27.welcome_recovery w JOIN regular27.registrations r ON r.id=w.registration_id
      WHERE w.registration_id=$1 AND w.state='needed'`,[target.registration_id])
    if(need){
      const guide=safeNotionUrl(notionUrl)
      if(!guide)throw Error('REGULAR_GUIDE_REQUIRED')
      await db.query('UPDATE regular27.discord_reissues SET includes_welcome=true WHERE receipt_id=$1',[receiptId])
      return {...basic,...welcomeFields(target.name,need.mode,courseName,need.label,guide)}
    }
  }
  return {...basic,courseName,kind:'reissue' as const}
}

// The worker commits a one-shot reservation before calling SOLAPI. A crash or
// uncertain response cannot trigger an automatic retry or burn the current link.
export async function runNextReissue(db:LedgerClient,provider:AlimtalkProvider,
  settings:Settings & {origin:string;notionUrl?:string}):Promise<Outcome> {
  const {sheetId,origin}=settings
  if (!origin?.startsWith('https://') || origin.length>255 || !URL.canParse(origin) ||
      new URL(origin).origin!==origin) throw Error('INVALID_REISSUE_CONFIG')
  await rosterVersion(db,sheetId)
  await db.query(`UPDATE regular27.discord_reissues SET state='review',finished_at=now()
    WHERE state='sending' AND reserved_at<=now()-interval '2 minutes'`)
  const job=await transaction(db,()=>claim(db,settings.notionUrl))
  if (!job) return 'empty'
  if (job==='cancelled') return job

  const token=randomBytes(32).toString('base64url')
  let messageId:string|null=null
  try {
    const result=await provider.send({...job,origin,token})
    if (result.accepted===true && typeof result.messageId==='string' &&
        /^[A-Za-z0-9_-]{1,120}$/.test(result.messageId)) messageId=result.messageId
  } catch { /* Provider diagnostics can include the private link and phone. */ }

  return transaction(db,async()=>{
    const target=await recipient(db,job.receiptId)
    // A repeated provider receipt cannot prove delivery of this private link.
    const fresh=messageId && !(await db.query(
      'SELECT 1 FROM regular27.discord_reissues WHERE message_id=$1 UNION ALL SELECT 1 FROM regular27.welcome_messages WHERE message_id=$1',
      [messageId])).rows.length
    const state=target && fresh ? 'accepted' : 'review'
    const {rows}=await db.query(`UPDATE regular27.discord_reissues
      SET state=$2,finished_at=now(),message_id=$3,token_hash=$4
      WHERE receipt_id=$1 AND state='sending' AND reserved_at>now()-interval '2 minutes'
      RETURNING registration_id`,[job.receiptId,state,state==='accepted'?messageId:null,
      state==='accepted'?digest(token):null])
    if (!rows.length || !target || state!=='accepted') return 'review'
    await db.query(`UPDATE regular27.discord_reissues SET token_hash=NULL
      WHERE registration_id=$1 AND receipt_id<>$2 AND token_hash IS NOT NULL`,
    [target.registration_id,job.receiptId])
    return 'accepted'
  })
}

// Called inside openDiscord's transaction only when the primary token misses.
// Until a student opens an accepted candidate, even a malicious request cannot
// invalidate their original SMS, OAuth attempt or existing browser session.
export async function activateReissue(db:LedgerClient,hash:string):Promise<boolean> {
  if (!(await db.query("SELECT to_regclass('regular27.discord_reissues') AS table_name")).rows[0]?.table_name)
    return false
  const {rows:[row]}=await db.query<{receipt_id:string}>(`SELECT receipt_id
    FROM regular27.discord_reissues WHERE state='accepted' AND token_hash=$1 AND expires_at>now()`,[hash])
  if (!row) return false
  const target=await recipient(db,row.receipt_id)
  if (!target) return false
  const {rows}=await db.query(`UPDATE regular27.discord_links d SET token_hash=q.token_hash,
    generation=d.generation+1,issued_at=q.reserved_at,expires_at=q.expires_at
    FROM regular27.discord_reissues q WHERE d.registration_id=$1 AND q.registration_id=d.registration_id
    AND q.generation=d.generation AND q.token_hash=$2 AND q.state='accepted' AND q.expires_at>now()
    AND d.state='issued' AND d.discord_id IS NULL RETURNING d.registration_id`,[target.registration_id,hash])
  if (!rows.length) return false
  await db.query('DELETE FROM regular27.discord_sessions WHERE registration_id=$1',[target.registration_id])
  await db.query('UPDATE regular27.discord_reissues SET token_hash=NULL WHERE registration_id=$1 AND token_hash IS NOT NULL',
    [target.registration_id])
  return true
}

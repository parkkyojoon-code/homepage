import {randomUUID} from 'node:crypto'
import {z} from 'zod'
import type {LedgerClient} from '../daechion/ledger'
import type {AlimtalkProvider} from './alimtalk'
import {operon} from './public'
import {automationTransaction} from '../daechion/automation-store'
import {mintDiscordLink,requireRoster} from './discord-store'
import {safeNotionUrl} from './welcome-links'
import {verifyWelcomeWeb} from './welcome-readiness'
import {noticePhoneSql} from './notice-recipient'

type Settings={origin:string;notionUrl:string;sheetId:string}
type Scope={studentKey:string;registrationId:string}|{from:string}
const target=z.union([
  z.strictObject({studentKey:z.string().regex(/^R27-\d{3,10}$/),registrationId:z.uuidv4()}),
  z.strictObject({from:z.iso.datetime({offset:true})}),
])

export function welcomeSettings(settings:Settings) {
  const {origin,sheetId}=settings
  const notionUrl=safeNotionUrl(settings.notionUrl)
  if (!notionUrl||!sheetId?.trim()||!origin?.startsWith('https://')||origin.length>255||
      !URL.canParse(origin)||new URL(origin).origin!==origin) throw Error('INVALID_WELCOME_CONFIG')
  return {origin,sheetId,notionUrl}
}

// The student can choose a guardian or another trusted recipient. Never send
// their full name, login details or payer information to that number.
function maskedStudent(name:string) {
  const letters=Array.from(name.replace(/[^\p{L}]/gu,''))
  if (letters.length<2) return '*'
  return letters[0]+'*'+(letters.length>2?letters.at(-1):'')
}

// Only a confirmed, unissued registration may reserve a send. Committing before
// calling SOLAPI means lost replies never turn into another send after restart.
export async function runNextWelcome(db:LedgerClient,provider:AlimtalkProvider,settings:Settings,
  scope:Scope,request:typeof fetch=fetch):Promise<'empty'|'accepted'|'review'> {
  const cfg=welcomeSettings(settings)
  if (!target.safeParse(scope).success) throw Error('INVALID_WELCOME_SCOPE')
  await requireRoster(db,cfg.sheetId)
  const one='registrationId' in scope
  const params=one?[scope.registrationId,scope.studentKey]:[scope.from]
  const eligible=`FROM regular27.discord_eligible e JOIN regular27.registrations r ON e.registration_id=r.id
      JOIN regular27.students s ON s.student_key=e.student_key
      WHERE ${one?'e.registration_id=$1 AND e.student_key=$2':'e.confirmed_at>=$1::timestamptz'}
        AND ${noticePhoneSql} ~ '^010[0-9]{8}$'
        AND NOT EXISTS (SELECT 1 FROM regular27.discord_links d WHERE d.registration_id=r.id)`
  // Skip network checks when idle. Never hold locks during an HTTP request.
  if (!(await db.query(`SELECT 1 ${eligible} LIMIT 1`,params)).rows.length) return 'empty'
  await verifyWelcomeWeb(db,cfg,request)
  const job=await automationTransaction(db,async()=>{
    const {rows:[row]}=await db.query(`SELECT r.id,${noticePhoneSql} AS notice_phone,r.mode,r.class_label,
      r.section->>'productName' AS product_name,s.name ${eligible}
      ORDER BY e.confirmed_at,r.id LIMIT 1 FOR UPDATE OF r,s SKIP LOCKED`,params)
    if (!row) return null
    // A pause can be committed while the locking SELECT still has an older
    // snapshot of the eligibility view. Recheck with the registration locked.
    if(!(await db.query('SELECT 1 FROM regular27.discord_eligible WHERE registration_id=$1',[row.id])).rows.length)
      return null
    const id=String(row.id),receiptId=randomUUID()
    const {token}=await mintDiscordLink(db,id)
    const kind=row.mode==='online'?'online' as const:'offline' as const
    await db.query(`INSERT INTO regular27.welcome_messages(registration_id,receipt_id,state)
      VALUES ($1,$2,'sending')`,[id,receiptId])
    // The roster combines both labels. The approved templates use two separate fields.
    const label=String(row.class_label)
    const prefix=row.product_name ? row.product_name+' · ' : ''
    return {receiptId,phone:String(row.notice_phone),kind,token,origin:cfg.origin,
      courseName:String(row.product_name ?? operon.name),classLabel:label.startsWith(prefix)?label.slice(prefix.length):label,
      studentLabel:maskedStudent(String(row.name)),
      notionUrl:cfg.notionUrl}
  })
  if (!job) return 'empty'
  let messageId:string|null=null
  try {
    const reply=await provider.send(job)
    if (reply.accepted===true && typeof reply.messageId==='string' &&
        /^[A-Za-z0-9_-]{1,120}$/.test(reply.messageId)) messageId=reply.messageId
  } catch { /* Provider errors can contain the phone and private link. */ }
  const {rows}=await db.query(`UPDATE regular27.welcome_messages SET
    state=CASE WHEN $2::text IS NOT NULL THEN 'accepted' ELSE 'review' END,
    finished_at=now(),message_id=$2,reason=CASE WHEN $2::text IS NULL THEN 'unconfirmed' END
    WHERE receipt_id=$1 AND state='sending' RETURNING state`,[job.receiptId,messageId])
  return rows[0]?.state==='accepted'?'accepted':'review'
}

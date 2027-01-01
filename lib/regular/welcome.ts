import {randomUUID} from 'node:crypto'
import {z} from 'zod'
import type {LedgerClient} from '../daechion/ledger'
import type {ReadyMessageProvider} from '../daechion/ready-message'
import {automationTransaction} from '../daechion/automation-store'
import {mintDiscordLink,requireRoster} from './discord-store'
import {safeNotionUrl} from './welcome-links'
import {verifyWelcomeWeb} from './welcome-readiness'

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

function textFor(settings:Settings,token:string,online:boolean) {
  return [
    '[박교준 수리논술] 오페론 정규반 등록이 확인되었습니다.',
    '',
    '디스코드 연결과 대치온 등록 상태 확인',
    settings.origin+'/regular/discord#link='+token,
    '학생 본인만 48시간 안에 계정 연결을 확정해 주세요. 다른 사람에게 전달하지 마세요.',
    '',
    '학생카드 작성, 대치온 이용, 과제 제출 및 첨삭 안내',
    settings.notionUrl,
    '대치온 등록 완료 후 학생 번호로 로그인해 주세요. 기존 계정은 기존 비밀번호, 새 계정은 학생 번호 끝 4자리로 로그인 후 비밀번호를 변경해 주세요.',
    online?'온라인 수강생은 학생카드에 교재 배송지를 꼭 적어 주세요.':'현장 수강생은 교재를 수업 현장에서 받습니다.',
    '이미 작성한 학생카드는 다시 제출하지 않으셔도 됩니다.',
  ].join('\n')
}

// Only a confirmed, unissued registration may reserve a send. Committing before
// calling SOLAPI means lost replies never turn into another send after restart.
export async function runNextWelcome(db:LedgerClient,provider:ReadyMessageProvider,settings:Settings,
  scope:Scope,request:typeof fetch=fetch):Promise<'empty'|'accepted'|'review'> {
  const cfg=welcomeSettings(settings)
  if (!target.safeParse(scope).success) throw Error('INVALID_WELCOME_SCOPE')
  await requireRoster(db,cfg.sheetId)
  const one='registrationId' in scope
  const params=one?[scope.registrationId,scope.studentKey]:[scope.from]
  const eligible=`FROM regular27.discord_eligible e JOIN regular27.registrations r ON e.registration_id=r.id
      JOIN regular27.students s ON s.student_key=e.student_key
      WHERE ${one?'e.registration_id=$1 AND e.student_key=$2':'e.confirmed_at>=$1::timestamptz'}
        AND NOT EXISTS (SELECT 1 FROM regular27.discord_links d WHERE d.registration_id=r.id)`
  // Skip network checks when idle. Never hold locks during an HTTP request.
  if (!(await db.query(`SELECT 1 ${eligible} LIMIT 1`,params)).rows.length) return 'empty'
  await verifyWelcomeWeb(db,cfg,request)
  const job=await automationTransaction(db,async()=>{
    const {rows:[row]}=await db.query(`SELECT r.id,s.student_phone,r.mode ${eligible}
      ORDER BY e.confirmed_at,r.id LIMIT 1 FOR UPDATE OF r,s SKIP LOCKED`,params)
    if (!row) return null
    const id=String(row.id),receiptId=randomUUID()
    const {token}=await mintDiscordLink(db,id)
    const text=textFor(cfg,token,row.mode==='online')
    if (Buffer.byteLength(text,'utf8')>2000) throw Error('INVALID_WELCOME_CONFIG')
    await db.query(`INSERT INTO regular27.welcome_messages(registration_id,receipt_id,state)
      VALUES ($1,$2,'sending')`,[id,receiptId])
    return {receiptId,phone:String(row.student_phone),text}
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

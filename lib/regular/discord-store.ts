import { createHash, randomBytes } from 'node:crypto'
import type { LedgerClient } from '../daechion/ledger'
import { automationTransaction as transaction } from '../daechion/automation-store'
import { DiscordFlowError, type DiscordView, type DiscordIssue } from './discord-contract'
import { activateReissue } from './discord-reissue'

type DB=LedgerClient
type Row=Record<string,unknown>
const random=()=>randomBytes(32).toString('base64url')
const hash=(s:string)=>createHash('sha256').update(s).digest('base64url')
function digest(value:string) {
  if (!/^[a-zA-Z0-9_-]{43}$/.test(value)) throw new DiscordFlowError('invalid')
  return hash(value)
}
const userId=/^[1-9]\d{16,19}$/
const issues:Record<DiscordIssue,string>={
  identity:'직원·봇 계정 또는 다른 학생과의 중복 연결을 확인해 주세요.',
  invite:'본인 한정 초대의 발급 여부를 확인해 주세요.',
  role:'해당 반 역할과 봇의 역할 순서를 확인해 주세요.',
  room:'개인관리방 생성 여부와 접근 권한, 카테고리와 서버의 남은 자리를 확인해 주세요. 중복 개설하지 마세요.',
  auth:'수리논술 서버의 봇 인증과 권한을 확인해 주세요.',
  network:'디스코드 응답을 확인하지 못했습니다.',
  settings:'서버·반 역할·개인방 분류 설정을 확인해 주세요.',
}

export async function requireRoster(db:DB,fileId:string|undefined) {
  if (!fileId || !(await db.query(`SELECT 1 FROM regular27.intake
    WHERE singleton AND roster_imported_at IS NOT NULL AND roster_file=$1`,[fileId])).rows.length)
    throw new DiscordFlowError('disabled')
}

// Expose a link once to the authorized sender, never on the board, in a
// worksheet, in server logs, or as part of the public receipt endpoint.
export async function issueDiscord(db:DB,id:string,key:string,reissue:boolean) {
  return transaction(db,async()=>{
    const {rows:[eligible]}=await db.query(`SELECT 1 FROM regular27.discord_eligible e
      JOIN regular27.registrations r ON r.id=e.registration_id
      WHERE e.registration_id=$1 AND e.student_key=$2 FOR UPDATE OF r`,[id,key])
    if (!eligible) throw new DiscordFlowError('invalid')
    if (!(await db.query('SELECT 1 FROM regular27.discord_eligible WHERE registration_id=$1',[id])).rows.length)
      throw new DiscordFlowError('conflict')
    if (reissue && (await db.query("SELECT to_regclass('regular27.welcome_messages') AS messages")).rows[0]?.messages) {
      const {rows:[active]}=await db.query("SELECT reserved_at>now()-interval '2 minutes' AS recent FROM regular27.welcome_messages WHERE registration_id=$1 AND state='sending' FOR UPDATE",[id])
      if (active?.recent) throw new DiscordFlowError('conflict')
      if (active) await db.query("UPDATE regular27.welcome_messages SET state='review',reason='interrupted',finished_at=now() WHERE registration_id=$1",[id])
    }
    return mintDiscordLink(db,id,reissue)
  })
}

// Both senders first lock the eligible registration. The automated sender
// calls this inside the same transaction as its one-time send reservation.
export async function mintDiscordLink(db:DB,id:string,reissue=false) {
  const token=random()
  const {rows:[issued]}=await db.query(reissue ?
    `UPDATE regular27.discord_links SET token_hash=$2,generation=generation+1,issued_at=now(),
     expires_at=now()+interval '48 hours' WHERE registration_id=$1 RETURNING expires_at` :
    `INSERT INTO regular27.discord_links(registration_id,token_hash) VALUES($1,$2)
     ON CONFLICT DO NOTHING RETURNING expires_at`,[id,hash(token)])
  if (!issued) throw new DiscordFlowError('conflict')
  await db.query('DELETE FROM regular27.discord_sessions WHERE registration_id=$1 OR expires_at<=now()',[id])
  return {token,expiresAt:new Date(issued.expires_at as string).toISOString()}
}

export async function withDiscordBoard(db:DB,registrations:Row[]) {
  const {rows}=await db.query(`SELECT e.registration_id,
    CASE WHEN d.registration_id IS NULL THEN 'waiting'
      WHEN d.state='invite' AND (to_jsonb(d)->>'invite_started_at')::timestamptz<=now()-interval '15 minutes' THEN 'invite_delayed'
      WHEN d.state='invite' AND (d.invite_requested OR to_jsonb(d)->>'invite_started_at' IS NOT NULL) THEN 'invite_pending'
      WHEN d.state='issued' AND d.expires_at<=now() THEN 'expired'
      WHEN d.state='invite' AND (d.invite_until IS NULL OR d.invite_until<=now()) AND d.lease IS NULL
        AND NOT d.invite_requested THEN 'invite_expired' ELSE d.state END AS status,
    d.issue,d.discord_id,d.room_id
    FROM regular27.discord_eligible e LEFT JOIN regular27.discord_links d USING(registration_id)`)
  const index=new Map(rows.map(r=>[r.registration_id,r]))
  return registrations.map(row=>{
    const link=index.get(row.id)
    if (!link) return row
    return {...row,discord:{status:link.status,userId:link.discord_id,roomId:link.room_id,canIssue:true,
      issue:link.issue ? issues[link.issue as DiscordIssue] : null}}
  })
}

// Always lock the link before its sessions. Two SMS openings may establish
// browser sessions but only the first explicit confirmation can consume it.
async function sessionRow(db:DB,session:string,lock=false) {
  const key=digest(session)
  if (lock) await db.query(`SELECT registration_id FROM regular27.discord_links WHERE registration_id=(
    SELECT registration_id FROM regular27.discord_sessions WHERE session_hash=$1) FOR UPDATE`,[key])
  const {rows:[row]}=await db.query(`SELECT d.*,s.candidate_id,s.candidate_name,s.authorized,
    e.class_label,e.lms_state,d.invite_until>now() AS active_invite
    FROM regular27.discord_sessions s JOIN regular27.discord_links d USING(registration_id,generation)
    JOIN regular27.discord_eligible e USING(registration_id)
    WHERE s.session_hash=$1 AND s.expires_at>now() AND
      ((s.authorized AND s.candidate_id=d.discord_id) OR
       (NOT s.authorized AND d.token_hash IS NOT NULL AND d.expires_at>now()))`,[key])
  if (!row) throw new DiscordFlowError('invalid')
  return row
}

function view(row:Row,session:string):DiscordView {
  const base={classLabel:String(row.class_label),lms:row.lms_state as DiscordView['lms']}
  if (!row.candidate_id) return {...base,status:'login'}
  const account={id:String(row.candidate_id),username:String(row.candidate_name)}
  if (!row.authorized) return {...base,status:'confirm',account,
    confirmation:hash([session,row.registration_id,row.generation,account.id,row.class_label].join(':'))}
  const status=row.state as DiscordView['status']
  if (status==='ready') return {...base,status,account,
    roomUrl:'https://discord.com/channels/'+row.guild_id+'/'+row.room_id}
  if (status==='invite' && row.active_invite && row.invite_code)
    return {...base,status,account,inviteUrl:'https://discord.gg/'+row.invite_code,
      expiresAt:new Date(row.invite_until as string).toISOString()}
  return {...base,status,account}
}

export async function openDiscord(db:DB,token:string) {
  const session=random()
  return transaction(db,async()=>{
    const key=digest(token)
    const find=async()=>(await db.query(`SELECT d.registration_id,d.generation FROM regular27.discord_links d
      JOIN regular27.discord_eligible e USING(registration_id)
      WHERE d.token_hash=$1 AND d.expires_at>now() FOR UPDATE OF d`,[key])).rows[0]
    let link=await find()
    // Merely asking for an SMS cannot invalidate the student's existing link.
    if (!link && await activateReissue(db,key)) link=await find()
    if (!link) throw new DiscordFlowError('invalid')
    await db.query(`INSERT INTO regular27.discord_sessions(session_hash,registration_id,generation)
      VALUES($1,$2,$3)`,[hash(session),link.registration_id,link.generation])
    return {session,view:view(await sessionRow(db,session),session)}
  })
}

export async function readDiscord(db:DB,session:string) {
  return view(await sessionRow(db,session),session)
}

// A returning student has no usable SMS token. Reserve a fresh browser cookie
// without granting it access to any registration. Only the account reported
// by Discord can turn it into a student session after a one-time PKCE callback.
export async function beginDiscordResume(db:DB,verifier:string) {
  const state=random(), session=random()
  await db.query(`WITH expired AS (
    DELETE FROM regular27.discord_resume_attempts WHERE expires_at<=now())
    INSERT INTO regular27.discord_resume_attempts(state_hash,verifier_hash,expires_at)
    VALUES($1,$2,now()+interval '10 minutes')`,[hash(state),hash(session+':'+verifier)])
  return {state,session}
}

export async function consumeDiscordResume(db:DB,session:string,state:string,verifier:string) {
  const {rows:[attempt]}=await db.query<{expires_at:Date}>(`DELETE FROM regular27.discord_resume_attempts
    WHERE state_hash=$1 AND verifier_hash=$2 AND expires_at>now()
    RETURNING expires_at`,[digest(state),hash(session+':'+verifier)])
  if (!attempt) throw new DiscordFlowError('invalid')
  return attempt.expires_at
}

export async function finishDiscordResume(db:DB,session:string,expiresAt:Date,user:{id:string;username:string}) {
  if (!userId.test(user.id) || !user.username.trim() || user.username.length>80)
    throw new DiscordFlowError('invalid')
  return transaction(db,async()=>{
    const {rows:[link]}=await db.query(`SELECT d.registration_id,d.generation,d.state
      FROM regular27.discord_links d JOIN regular27.discord_eligible e USING(registration_id)
      WHERE d.discord_id=$1 AND $2::timestamptz>now() FOR UPDATE OF d`,[user.id,expiresAt])
    if (!link) return false
    // The worker's room_id path only verifies existing membership, role and
    // channel. It never restores removed permissions or creates a second room.
    // A review or in-flight job must retain its status, lease and retry delay.
    if (link.state==='ready') {
      await db.query(`UPDATE regular27.discord_links SET state='checking',ready_at=NULL,next_try=now()
        WHERE registration_id=$1 AND room_id IS NOT NULL`,[link.registration_id])
    }
    await db.query('DELETE FROM regular27.discord_sessions WHERE expires_at<=now()')
    await db.query(`INSERT INTO regular27.discord_sessions(
      session_hash,registration_id,generation,candidate_id,candidate_name,authorized)
      VALUES($1,$2,$3,$4,$5,true)`,[digest(session),link.registration_id,link.generation,user.id,user.username])
    return true
  })
}

export async function beginDiscord(db:DB,session:string) {
  return transaction(db,async()=>{
    const row=await sessionRow(db,session,true)
    if (row.authorized) throw new DiscordFlowError('conflict')
    const state=random()
    await db.query(`UPDATE regular27.discord_sessions SET oauth_hash=$2,oauth_until=now()+interval '10 minutes',
      attempt_hash=NULL,candidate_id=NULL,candidate_name=NULL WHERE session_hash=$1`,[hash(session),hash(state)])
    return state
  })
}

export async function consumeDiscordState(db:DB,session:string,state:string) {
  const attempt=random()
  const {rows}=await db.query(`UPDATE regular27.discord_sessions s SET oauth_hash=NULL,attempt_hash=$3
    FROM regular27.discord_links d WHERE s.registration_id=d.registration_id AND s.generation=d.generation
      AND s.session_hash=$1 AND s.oauth_hash=$2 AND NOT s.authorized AND s.oauth_until>now()
      AND d.token_hash IS NOT NULL AND d.expires_at>now() AND s.expires_at>now()
      RETURNING s.registration_id`,[digest(session),digest(state),hash(attempt)])
  if (rows.length!==1) throw new DiscordFlowError('invalid')
  return attempt
}

export async function finishDiscord(db:DB,session:string,attempt:string,user:{id:string;username:string}) {
  if (!userId.test(user.id) || !user.username.trim() || user.username.length>80)
    throw new DiscordFlowError('invalid')
  await transaction(db,async()=>{
    const row=await sessionRow(db,session,true)
    if (row.authorized || (row.discord_id && row.discord_id!==user.id)) throw new DiscordFlowError('conflict')
    const {rows}=await db.query(`UPDATE regular27.discord_sessions SET candidate_id=$3,candidate_name=$4,
      attempt_hash=NULL,oauth_until=NULL WHERE session_hash=$1 AND attempt_hash=$2 AND oauth_until>now()
      RETURNING registration_id`,[hash(session),digest(attempt),user.id,user.username])
    if (!rows.length) throw new DiscordFlowError('invalid')
  })
}

export async function confirmDiscord(db:DB,session:string,id:string,confirmation:string) {
  try {
    return await transaction(db,async()=>{
      const row=await sessionRow(db,session,true)
      const shown=view(row,session)
      if (shown.status!=='confirm' || !userId.test(id) || row.candidate_id!==id ||
          !confirmation || shown.confirmation!==confirmation || (row.discord_id && row.discord_id!==id))
        throw new DiscordFlowError('conflict')
      // A new link for an already linked student restores access to the same
      // status page. It cannot replace the account or schedule another room.
      const {rows}=await db.query(`UPDATE regular27.discord_links SET token_hash=NULL,
          discord_id=$2,bound_at=coalesce(bound_at,now()),
          state=CASE WHEN discord_id IS NULL OR state='ready' THEN 'checking' ELSE state END,
          ready_at=NULL,
          next_try=CASE WHEN discord_id IS NULL OR state='ready' THEN now() ELSE next_try END
        WHERE registration_id=$1 AND token_hash IS NOT NULL AND expires_at>now()
          AND (discord_id IS NULL OR discord_id=$2) RETURNING registration_id`,[row.registration_id,id])
      if (rows.length!==1) throw new DiscordFlowError('invalid')
      await db.query('DELETE FROM regular27.discord_sessions WHERE registration_id=$1 AND session_hash<>$2',
        [row.registration_id,hash(session)])
      await db.query('UPDATE regular27.discord_sessions SET authorized=true WHERE session_hash=$1',[hash(session)])
      return readDiscord(db,session)
    })
  } catch (error) {
    if ((error as {code?:string})?.code==='23505') throw new DiscordFlowError('conflict')
    throw error
  }
}

export async function checkDiscord(db:DB,session:string) {
  return transaction(db,async()=>{
    const row=await sessionRow(db,session,true)
    if (!row.authorized) throw new DiscordFlowError('invalid')
    if (['checking','rules','invite'].includes(String(row.state)) && !row.lease) {
      if (Number(row.failures)>0) return view(row,session)
      const {rows}=await db.query(`UPDATE regular27.discord_links SET next_try=now(),last_check=now(),
          invite_requested=invite_requested OR (state='invite' AND (invite_until IS NULL OR invite_until<=now()))
        WHERE registration_id=$1 AND (last_check IS NULL OR last_check<=now()-interval '5 seconds')
        RETURNING registration_id`,[row.registration_id])
      if (!rows.length) throw new DiscordFlowError('wait')
    }
    return readDiscord(db,session)
  })
}

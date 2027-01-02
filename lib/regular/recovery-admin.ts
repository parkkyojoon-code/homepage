import { automationTransaction as transaction } from '../daechion/automation-store'
import type { LedgerClient } from '../daechion/ledger'
import { DiscordFlowError } from './discord-contract'

// Distinguish read-only reconciliation from explicitly authorizing a first
// setup. Never clear a write fence, reset an identity or re-issue an invite.
const reviewable=`d.state='review' AND d.lease IS NULL AND d.discord_id IS NOT NULL
  AND d.guild_id IS NOT NULL AND d.role_id IS NOT NULL AND d.category_id IS NOT NULL`
const existingRoom='(d.room_id IS NOT NULL OR d.room_started)'
const unfinishedSetup=`d.room_id IS NULL AND NOT d.room_started
  AND d.failures>=4 AND d.issue IN ('network','room')`

export async function withRecoveryBoard(db:LedgerClient,rows:Record<string,unknown>[]) {
  const result=await db.query(`SELECT e.registration_id,p.paused_at IS NOT NULL AS paused,
    d.registration_id IS NULL AS before_issue,
    (p.paused_at IS NULL AND ${reviewable} AND ${existingRoom}) AS can_recheck,
    (p.paused_at IS NULL AND ${reviewable} AND ${unfinishedSetup}) AS can_resume_setup,
    CASE WHEN q.state='sending' AND q.reserved_at<=now()-interval '2 minutes' THEN 'review'
      WHEN q.state='queued' AND q.requested_at<=now()-interval '5 minutes' THEN 'cancelled'
      ELSE q.state END AS status,q.requested_at
    FROM regular27.confirmed_enrollments e LEFT JOIN regular27.discord_links d USING(registration_id)
    LEFT JOIN regular27.discord_pauses p USING(registration_id)
    LEFT JOIN LATERAL (SELECT state,requested_at,reserved_at FROM regular27.discord_reissues
      WHERE registration_id=d.registration_id ORDER BY requested_at DESC LIMIT 1) q ON true`)
  const byId=new Map(result.rows.map(row=>[row.registration_id,row]))
  return rows.map(row=>{
    const info=byId.get(row.id)
    if (!info) return row
    return {...row,recovery:{paused:info.paused,status:info.status,
      ...(info.before_issue===true && {beforeIssue:true}),
      ...(info.can_recheck===true && {canRecheck:true}),
      ...(info.can_resume_setup===true && {canResumeSetup:true}),
      at:info.requested_at?new Date(String(info.requested_at)).toISOString():null}}
  })
}

// A stored room pins verification to that exact ID. When its create response
// was lost, room_started fences off *both* role and room writes in provision().
// The setup action preserves role_started. If Discord no longer shows the
// existing role the worker stops rather than issuing the same role again.
export async function recheckDiscordRoom(db:LedgerClient,id:string,key:string,resumeSetup=false){
  const {rows}=await db.query(`UPDATE regular27.discord_links d
    SET state='checking',next_try=now(),failures=0,invite_requested=false,issue=NULL
    FROM regular27.discord_eligible e
    WHERE e.registration_id=d.registration_id AND e.registration_id=$1 AND e.student_key=$2
      AND ${reviewable} AND ${resumeSetup?unfinishedSetup:existingRoom}
    RETURNING d.registration_id`,[id,key])
  if(!rows.length)throw new DiscordFlowError('conflict')
}

// A stop applies to the academy connection flow only. Discord moderation and
// withdrawals stay manual. Reopening does not recreate an invite, role or room.
export async function setRecoveryPaused(db:LedgerClient,id:string,key:string,paused:boolean,beforeIssue=false) {
  await transaction(db,async()=>{
    const registration=await db.query(`SELECT r.id
      FROM regular27.confirmed_enrollments e JOIN regular27.registrations r ON r.id=e.registration_id
      WHERE e.registration_id=$1 AND e.student_key=$2 FOR UPDATE OF r`,[id,key])
    if (!registration.rows.length) throw new DiscordFlowError('invalid')
    // Re-read after acquiring the registration lock. The sender may have
    // committed a reservation while the staff member had the screen open.
    const {rows:[row]}=await db.query(`SELECT lease_until>now() AS busy FROM regular27.discord_links
      WHERE registration_id=$1 FOR UPDATE`,[id])
    if (beforeIssue && row) throw new DiscordFlowError('conflict')
    if (!paused) {
      const resumed=await db.query('DELETE FROM regular27.discord_pauses WHERE registration_id=$1 RETURNING registration_id',[id])
      if (!resumed.rows.length) return
      // Old pauses cleared next_try, including after transient failures. Resume
      // only unfinished work. Keep backoff, previous writes and review fences.
      await db.query(`UPDATE regular27.discord_links SET next_try=now()
        WHERE registration_id=$1 AND next_try IS NULL AND lease IS NULL
          AND (state IN ('checking','creating') OR (state IN ('invite','rules') AND failures>0))`,[id])
      return
    }
    if (row?.busy || (await db.query(`SELECT 1 FROM regular27.discord_reissues
      WHERE registration_id=$1 AND state='sending' AND reserved_at>now()-interval '2 minutes'
      UNION ALL SELECT 1 FROM regular27.welcome_messages
      WHERE registration_id=$1 AND state='sending' AND reserved_at>now()-interval '2 minutes'`,[id])).rows.length)
      throw new DiscordFlowError('conflict')
    const inserted=await db.query(`INSERT INTO regular27.discord_pauses(registration_id)
      VALUES($1) ON CONFLICT DO NOTHING RETURNING registration_id`,[id])
    if (!inserted.rows.length) return
    // discord_eligible excludes paused rows. Keep a provider's retry deadline
    // but discard invites and require a fresh request after their cancellation.
    await db.query(`UPDATE regular27.discord_links SET expires_at=now(),generation=generation+1,
      invite_code=NULL,invite_until=NULL,invite_requested=CASE WHEN state='invite' THEN false ELSE invite_requested END,
      next_try=CASE WHEN failures>0 AND next_try>now() THEN next_try END,
      lease=NULL,lease_until=NULL WHERE registration_id=$1`,[id])
    await db.query('DELETE FROM regular27.discord_sessions WHERE registration_id=$1',[id])
    await db.query(`UPDATE regular27.discord_reissues SET token_hash=NULL,
      state=CASE WHEN state='queued' THEN 'cancelled' WHEN state='sending' THEN 'review' ELSE state END,
      finished_at=coalesce(finished_at,now()) WHERE registration_id=$1
        AND (state IN ('queued','sending') OR token_hash IS NOT NULL)`,[id])
  })
}

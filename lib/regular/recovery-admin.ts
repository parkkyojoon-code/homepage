import { automationTransaction as transaction } from '../daechion/automation-store'
import type { LedgerClient } from '../daechion/ledger'
import { DiscordFlowError } from './discord-contract'

export async function withRecoveryBoard(db:LedgerClient,rows:Record<string,unknown>[]) {
  const result=await db.query(`SELECT d.registration_id,p.paused_at IS NOT NULL AS paused,
    CASE WHEN q.state='sending' AND q.reserved_at<=now()-interval '2 minutes' THEN 'review'
      WHEN q.state='queued' AND q.requested_at<=now()-interval '5 minutes' THEN 'cancelled'
      ELSE q.state END AS status,q.requested_at
    FROM regular27.confirmed_enrollments e JOIN regular27.discord_links d USING(registration_id)
    LEFT JOIN regular27.discord_pauses p USING(registration_id)
    LEFT JOIN LATERAL (SELECT state,requested_at,reserved_at FROM regular27.discord_reissues
      WHERE registration_id=d.registration_id ORDER BY requested_at DESC LIMIT 1) q ON true`)
  const byId=new Map(result.rows.map(row=>[row.registration_id,row]))
  return rows.map(row=>{
    const info=byId.get(row.id)
    if (!info) return row
    return {...row,recovery:{paused:info.paused,status:info.status,
      at:info.requested_at?new Date(String(info.requested_at)).toISOString():null}}
  })
}

// A stop applies to the academy connection flow only. Discord moderation and
// withdrawals stay manual. Reopening does not recreate an invite, role or room.
export async function setRecoveryPaused(db:LedgerClient,id:string,key:string,paused:boolean) {
  await transaction(db,async()=>{
    const {rows:[row]}=await db.query(`SELECT d.lease_until>now() AS busy
      FROM regular27.confirmed_enrollments e JOIN regular27.registrations r ON r.id=e.registration_id
      JOIN regular27.discord_links d ON d.registration_id=e.registration_id
      WHERE e.registration_id=$1 AND e.student_key=$2 FOR UPDATE OF r,d`,[id,key])
    if (!row) throw new DiscordFlowError('invalid')
    if (!paused) {
      await db.query('DELETE FROM regular27.discord_pauses WHERE registration_id=$1',[id])
      return
    }
    if (row.busy || (await db.query(`SELECT 1 FROM regular27.discord_reissues
      WHERE registration_id=$1 AND state='sending' AND reserved_at>now()-interval '2 minutes'
      UNION ALL SELECT 1 FROM regular27.welcome_messages
      WHERE registration_id=$1 AND state='sending' AND reserved_at>now()-interval '2 minutes'`,[id])).rows.length)
      throw new DiscordFlowError('conflict')
    const inserted=await db.query(`INSERT INTO regular27.discord_pauses(registration_id)
      VALUES($1) ON CONFLICT DO NOTHING RETURNING registration_id`,[id])
    if (!inserted.rows.length) return
    await db.query(`UPDATE regular27.discord_links SET expires_at=now(),generation=generation+1,
      invite_code=NULL,invite_until=NULL,next_try=NULL,lease=NULL,lease_until=NULL WHERE registration_id=$1`,[id])
    await db.query('DELETE FROM regular27.discord_sessions WHERE registration_id=$1',[id])
    await db.query(`UPDATE regular27.discord_reissues SET token_hash=NULL,
      state=CASE WHEN state='queued' THEN 'cancelled' WHEN state='sending' THEN 'review' ELSE state END,
      finished_at=coalesce(finished_at,now()) WHERE registration_id=$1
        AND (state IN ('queued','sending') OR token_hash IS NOT NULL)`,[id])
  })
}

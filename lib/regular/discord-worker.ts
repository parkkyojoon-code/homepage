import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { LedgerClient } from '../daechion/ledger'
import { sectionSchema } from './policy'
import { DiscordProviderError, type DiscordConfig, type DiscordPort, type RoomTarget } from './discord-contract'

const id=z.string().regex(/^[1-9]\d{16,19}$/)
const fallbackCategoryIds=z.array(id).max(49).optional()
const section=z.strictObject({label:z.string().trim().min(1).max(300),roleId:id,categoryId:id.optional(),
  fallbackCategoryIds,match:z.literal('campus').optional()})
const settings=z.strictObject({
  guildId:id,botId:id,entryChannelId:id,categoryId:id,fallbackCategoryIds,coachRoleId:id,ascenderRoleId:id,
  protectedUserIds:z.array(id).min(1),classes:z.record(z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),section),
})
const scopeSchema=z.union([
  z.strictObject({from:z.iso.datetime({offset:true})}),
  z.strictObject({registrationId:z.uuidv4(),studentKey:z.string().regex(/^R27-\d{3,10}$/),discordId:id}),
])
export type DiscordSettings=z.infer<typeof settings>
export type DiscordScope=z.infer<typeof scopeSchema>
type Provider=(config:DiscordConfig)=>DiscordPort
type DB=LedgerClient
type Outcome='empty'|'stale'|'invite'|'rules'|'ready'|'pending'|'review'
class Stale extends Error {}

// A section with a dedicated category must opt in to its own overflow list.
// Never send it to another class's category just because there is room there.
export function roomCategories(cfg:DiscordSettings,target:DiscordSettings['classes'][string]) {
  const spare=target.fallbackCategoryIds ?? (target.categoryId ? [] : cfg.fallbackCategoryIds ?? [])
  return [target.categoryId ?? cfg.categoryId,...spare]
}

export function botSettings(cfg:DiscordSettings,categoryId=cfg.categoryId):DiscordConfig {
  return {guildId:cfg.guildId,botId:cfg.botId,categoryId,entryChannelId:cfg.entryChannelId,
    coachRoleId:cfg.coachRoleId,ascenderRoleId:cfg.ascenderRoleId,protectedUserIds:cfg.protectedUserIds,
    classRoles:Object.fromEntries(Object.entries(cfg.classes).map(([classId,c])=>[classId,c.roleId]))}
}

export function discordSettings(input:unknown) {
  const cfg=settings.parse(input)
  const values=Object.values(cfg.classes)
  const campuses=values.filter(c=>c.match==='campus').map(c=>c.label)
  const ids=[cfg.guildId,cfg.botId,cfg.entryChannelId,cfg.coachRoleId,cfg.ascenderRoleId,
    ...values.map(c=>c.roleId)]
  const classPools=values.map(c=>roomCategories(cfg,c))
  // In campus mode each group owns its primary and overflow categories.
  // Two timetables for the same campus still resolve to the same group.
  if (campuses.length) {
    const assigned=classPools.flat()
    if (values.some(c=>!c.categoryId) || new Set(assigned).size!==assigned.length)
      throw new DiscordProviderError('settings')
  }
  const groups=[[cfg.categoryId,...(cfg.fallbackCategoryIds ?? [])],...classPools]
  if (!values.length || new Set(ids).size!==ids.length || new Set(campuses).size!==campuses.length ||
      campuses.some(label=>label.length>80) || cfg.classes.online?.match==='campus' ||
      groups.some(group=>new Set(group).size!==group.length || group.some(value=>ids.includes(value))) ||
      new Set(groups.flat()).size>50)
    throw new DiscordProviderError('settings')
  return cfg
}

// Use the confirmed section, never a substring of the public label.
export function discordClassKey(cfg:DiscordSettings,input:unknown,classId:unknown,label:unknown) {
  const parsed=sectionSchema.safeParse(input)
  if (!parsed.success || !parsed.data.enabled || parsed.data.classId!==classId) return null
  const item=parsed.data
  const expected=item.mode==='online'?'온라인':item.campus+' · '+item.schedule
  if (label!==expected) return null
  const explicit=Object.hasOwn(cfg.classes,item.classId) ? cfg.classes[item.classId] : undefined
  const campus=item.mode==='offline' ? Object.entries(cfg.classes).find(([,c])=>
    c.match==='campus' && c.label===item.campus) : undefined
  if (explicit && !explicit.match)
    return !campus && explicit.label===expected ? item.classId : null
  return campus?.[0] ?? null
}

async function claim(db:DB,scope:DiscordScope) {
  const lease=randomUUID()
  const {rows:[row]}=await db.query(`WITH candidate AS (
    SELECT d.registration_id,e.student_key,e.class_id,e.class_label,r.section
    FROM regular27.discord_links d JOIN regular27.discord_eligible e USING(registration_id)
    JOIN regular27.registrations r ON r.id=e.registration_id
    WHERE d.next_try<=now() AND (d.lease IS NULL OR d.lease_until<=now())
      AND d.state IN ('checking','invite','rules','creating') AND d.discord_id IS NOT NULL
      AND ((d.registration_id=$1::uuid AND e.student_key=$2 AND d.discord_id=$3)
        OR d.bound_at>=$4::timestamptz)
    ORDER BY d.next_try,d.registration_id LIMIT 1 FOR UPDATE OF d SKIP LOCKED)
    UPDATE regular27.discord_links d SET lease=$5,lease_until=now()+interval '3 minutes'
    FROM candidate c WHERE d.registration_id=c.registration_id
    RETURNING d.registration_id,d.discord_id,d.state,d.guild_id,d.role_id,d.category_id,
      d.invite_requested,d.role_started,d.room_started,d.room_id,d.failures,
      c.student_key,c.class_id,c.class_label,c.section,
      d.invite_until>now() AS active_invite,d.bound_at>now()-interval '24 hours' AS recent`,
    ['registrationId' in scope?scope.registrationId:null,'studentKey' in scope?scope.studentKey:null,
      'discordId' in scope?scope.discordId:null,'from' in scope?scope.from:null,lease])
  if (!row) return null
  // Commit each write fence before contacting Discord. Never hold a database
  // transaction across a Discord request. An old worker cannot finish a new lease.
  async function save(changes:string,values:unknown[]=[],release=false) {
    const end=release ? 'lease=NULL,lease_until=NULL' : "lease_until=now()+interval '3 minutes'"
    const result=await db.query(`UPDATE regular27.discord_links d SET ${changes},${end}
      WHERE registration_id=$1 AND lease=$2 AND lease_until>now()
        AND EXISTS(SELECT 1 FROM regular27.discord_eligible e
          JOIN regular27.registrations r ON r.id=e.registration_id WHERE e.registration_id=d.registration_id
          AND e.class_id=$3 AND e.class_label=$4 AND r.section=$${5+values.length}::jsonb)
      RETURNING registration_id`,[row.registration_id,lease,row.class_id,row.class_label,...values,JSON.stringify(row.section)])
    if (!result.rows.length) throw new Stale()
  }
  return {row,save}
}

type Job=NonNullable<Awaited<ReturnType<typeof claim>>>

async function provision(job:Job,cfg:DiscordSettings,makeProvider:Provider):Promise<Outcome> {
  const {row,save}=job
  const key=discordClassKey(cfg,row.section,row.class_id,row.class_label)
  if (!key) throw new DiscordProviderError('settings')
  const target=cfg.classes[key]
  const userId=String(row.discord_id),roleId=target.roleId
  const categories=roomCategories(cfg,target)
  const categoryId=String(row.category_id ?? categories[0])
  if ((row.guild_id && row.guild_id!==cfg.guildId) || (row.role_id && row.role_id!==roleId) ||
      !categories.includes(categoryId) || ((row.room_id || row.room_started) && !row.category_id))
    throw new DiscordProviderError('settings')
  if (cfg.protectedUserIds.includes(userId) || userId===cfg.botId) throw new DiscordProviderError('identity')
  await save('guild_id=$5,role_id=$6,category_id=$7',[cfg.guildId,roleId,categoryId])
  let bot=makeProvider(botSettings(cfg,categoryId))
  const member=await bot.member(userId,roleId)
  const room:RoomTarget={userId,roleId,marker:'regular27:'+row.registration_id,
    name:String(row.student_key).toLowerCase()+'-개인관리방'}
  // A replacement link to an existing room permits reads only. Staff may
  // have intentionally removed the role or closed the room after enrollment.
  if (row.room_id) {
    if (member!=='assigned' || !await bot.verifyRoom(room,String(row.room_id)))
      throw new DiscordProviderError('room')
    await save("state='ready',ready_at=now(),issue=NULL,failures=0,next_try=NULL",[],true)
    return 'ready'
  }
  if (member==='absent' || member==='rules') {
    if (row.role_started || row.room_started || row.state==='creating') throw new DiscordProviderError('identity')
    if (member==='rules') {
      await save(`state='rules',issue=NULL,failures=0,invite_requested=false,invite_code=NULL,invite_until=NULL,
        next_try=CASE WHEN $5 THEN now()+interval '1 minute' END`,[row.recent],true)
      return 'rules'
    }
    if (row.state==='rules') throw new DiscordProviderError('identity')
    if (row.invite_requested && !row.active_invite) {
      // Only the initial binding or a manual recheck after expiry can mint an
      // invite. Never issue another one just because nobody has joined.
      await save("state='invite',invite_requested=false,invite_code=NULL,invite_until=NULL")
      const invite=await bot.invite(userId).catch(async error=>{
        if (error instanceof DiscordProviderError && error.beforeWrite && error.retryable) {
          await save('invite_requested=true')
          throw error
        }
        throw new DiscordProviderError('invite')
      })
      const expiry=Date.parse(invite.expiresAt)
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(invite.code) || !Number.isFinite(expiry) ||
          expiry<=Date.now() || expiry>Date.now()+900000) throw new DiscordProviderError('invite')
      await save(`invite_code=$5,invite_until=$6,issue=NULL,failures=0,
        next_try=now()+interval '20 seconds'`,[invite.code,invite.expiresAt],true)
    } else if (row.active_invite) {
      // Leave an existing invite untouched. Its code is write-only for this worker.
      await save(`state='invite',issue=NULL,failures=0,next_try=now()+interval '30 seconds'`,[],true)
    } else {
      await save(`state='invite',issue=NULL,failures=0,invite_code=NULL,invite_until=NULL,next_try=NULL`,[],true)
    }
    return 'invite'
  }
  if (member!=='member' && member!=='assigned') throw new DiscordProviderError('identity')
  await save(`state='creating',invite_code=NULL,invite_until=NULL,invite_requested=false`)
  // Once a create request may have been sent, only reconcile its pinned
  // category. A lost response must never create a second room in a spare.
  if (!row.room_started) {
    const next=await bot.planRoom(room,categories)
    if (!categories.includes(next)) throw new DiscordProviderError('settings')
    if (next!==categoryId) {
      await save('category_id=$5',[next])
      bot=makeProvider(botSettings(cfg,next))
    }
  }
  if (member==='member') {
    if (row.role_started || row.room_started) throw new DiscordProviderError('role')
    await save('role_started=true')
    try {await bot.addRole(userId,roleId)} catch (e) {
      if (e instanceof DiscordProviderError && e.beforeWrite && e.retryable) {
        await save('role_started=false')
        throw e
      }
      // A lost acknowledgement can be reconciled by a membership read only.
      if (!(e instanceof DiscordProviderError && e.code==='network')) throw e
    }
    if (await bot.member(userId,roleId)!=='assigned') throw new DiscordProviderError('role')
  }

  let channel=await bot.findRoom(room)
  if (!channel) {
    if (row.room_started) throw new DiscordProviderError('room')
    await save('room_started=true')
    try {channel=await bot.createRoom(room)} catch (e) {
      if (e instanceof DiscordProviderError && e.beforeWrite && e.retryable) {
        await save('room_started=false')
        throw e
      }
      if (!(e instanceof DiscordProviderError && e.code==='network')) throw e
      channel=await bot.findRoom(room)
    }
  }
  if (!channel || !id.safeParse(channel).success) throw new DiscordProviderError('room')
  await save('room_id=$5',[channel])
  if (!await bot.verifyRoom(room,channel) || await bot.member(userId,roleId)!=='assigned')
    throw new DiscordProviderError('room')
  await save("state='ready',ready_at=now(),issue=NULL,failures=0,next_try=NULL",[],true)
  return 'ready'
}

export async function runNextDiscord(db:DB,config:DiscordSettings,makeProvider:Provider,scope:DiscordScope):Promise<Outcome> {
  const cfg=discordSettings(config)
  const job=await claim(db,scopeSchema.parse(scope))
  if (!job) return 'empty'
  try {
    return await provision(job,cfg,makeProvider)
  } catch (error) {
    if (error instanceof Stale) return 'stale'
    const fault=error instanceof DiscordProviderError ? error : new DiscordProviderError('network')
    try {
      if (fault.retryable && Number(job.row.failures)<4) {
        const seconds=Math.max(5,Math.min(86400,fault.retrySeconds))
        await job.save(`failures=failures+1,issue=$5,next_try=now()+interval '1 second' * $6`,
          [fault.code,seconds],true)
        return 'pending'
      }
      await job.save(`state='review',issue=$5,invite_code=NULL,invite_until=NULL,next_try=NULL`,[fault.code],true)
      return 'review'
    } catch (saveError) {
      if (saveError instanceof Stale) return 'stale'
      throw saveError
    }
  }
}

import { z } from 'zod'
import { DiscordProviderError, discordInviteMaxAgeSeconds, validInviteWindow, type DiscordConfig, type DiscordIssue, type DiscordPort, type RoomTarget } from './discord-contract'

// Keep Discord snowflakes as strings. Permission flags extend beyond 32 bits.
const snowflake=z.string().regex(/^[1-9]\d{16,19}$/)
const bits=z.string().regex(/^\d{1,24}$/)
const user=z.object({id:snowflake,bot:z.boolean().optional(),system:z.boolean().optional()})
const memberData=z.object({user,roles:z.array(snowflake),pending:z.boolean().optional(),
  communication_disabled_until:z.iso.datetime({offset:true}).nullish()})
const role=z.object({id:snowflake,position:z.int().nonnegative(),managed:z.boolean(),permissions:bits,
  tags:z.object({bot_id:snowflake.optional()}).optional()})
const guildData=z.object({id:snowflake,owner_id:snowflake,roles:z.array(role),features:z.array(z.string())})
const overwrite=z.object({id:snowflake,type:z.union([z.literal(0),z.literal(1)]),allow:bits,deny:bits})
const channel=z.object({id:snowflake,guild_id:snowflake,type:z.int(),name:z.string(),topic:z.string().nullish(),
  parent_id:snowflake.nullish(),permission_overwrites:z.array(overwrite).optional()})
const reference=z.object({id:snowflake})
const metadata=z.object({max_age:z.int().min(1).max(discordInviteMaxAgeSeconds),max_uses:z.literal(1),uses:z.literal(0),
  temporary:z.literal(false),created_at:z.iso.datetime({offset:true})})
const inviteData=z.object({code:z.string().regex(/^[\w-]{1,128}$/),type:z.literal(0).optional(),
  guild:reference,guild_id:snowflake.optional(),channel:reference,inviter:reference.optional(),
  roles:z.array(z.unknown()).length(0).nullish(),expires_at:z.iso.datetime({offset:true}),
  ...metadata.partial().shape})

function flags(...indices:number[]) {
  return indices.reduce((mask,bit)=>mask | (BigInt(1)<<BigInt(bit)),BigInt(0))
}
const invite=flags(0),admin=flags(3),view=flags(10),read=view|flags(16),readWrite=read|flags(11)
const createThreads=flags(35,36),sendInThreads=flags(38)
const studentRoomDeny=invite|flags(17)|createThreads
const manageChannels=flags(4),manage=manageChannels|flags(28)
const unknownMember=Symbol('unknown member')
// Guild management, moderation and audit privileges identify privileged accounts.
const staff=flags(1,2,3,4,5,7,13,19,22,23,24,27,28,29,30,33,34,40,41)
// Mention, pin and slowmode exceptions may exist on ordinary accounts. Never grant
// these or invite creation through an announcement role.
const unsafeClass=staff|invite|flags(17,51,52)

function checked<T>(schema:z.ZodType<T>,value:unknown,code:DiscordIssue):T {
  const parsed=schema.safeParse(value)
  if (!parsed.success) throw new DiscordProviderError(code)
  return parsed.data
}

// Only reads completed before the mutation may release the worker's write fence.
async function preflight<T>(read:Promise<T>) {
  try { return await read }
  catch (e) {
    if (e instanceof DiscordProviderError && e.retryable)
      throw new DiscordProviderError(e.code,true,e.retrySeconds,true)
    throw e
  }
}

export function discordBot(config:DiscordConfig,token:string,fetcher:typeof fetch=fetch):DiscordPort {
  const {guildId,botId,entryChannelId,categoryId,coachRoleId,ascenderRoleId}=config
  const classes=Object.values(config.classRoles),team=[coachRoleId,ascenderRoleId]
  const ids=[guildId,botId,entryChannelId,categoryId,...team]
  if (!token || /\s/.test(token) || new Set(ids).size!==ids.length ||
      !z.array(snowflake).safeParse([...ids,...config.protectedUserIds]).success)
    throw new DiscordProviderError('settings')
  const guildPath='/guilds/'+guildId
  const headers={Authorization:'Bot '+token,'Content-Type':'application/json',
    'User-Agent':'DiscordBot (https://discord.com/users/'+botId+', 1.0)'}

  // Never propagate response bodies, request URLs (invite codes), or fetch errors.
  async function request(path:string,issue:DiscordIssue,method:'GET'|'POST'|'PUT'='GET',body?:unknown):Promise<unknown> {
    try {
      const res=await fetcher('https://discord.com/api/v10'+path,{method,headers,redirect:'error',
        cache:'no-store',signal:AbortSignal.timeout(10000),body:body===undefined?undefined:JSON.stringify(body)})
      if (res.status===401 || res.status===403) throw new DiscordProviderError('auth')
      if (res.status===429) {
        const delay=Number(res.headers.get('retry-after') ?? (await res.json().catch(()=>null))?.retry_after)
        throw new DiscordProviderError('network',true,Number.isFinite(delay) && delay>0?Math.ceil(delay):60,method!=='GET')
      }
      if (res.status>=500) throw new DiscordProviderError('network',method==='GET')
      if (method==='PUT' && res.status===204) return
      if (res.status===404 && method==='GET' && path.startsWith(guildPath+'/members/') &&
          issue==='identity' && (await res.json())?.code===10007) return unknownMember
      if (method==='PUT' || (res.status!==200 && !(method==='POST' && res.status===201)))
        throw new DiscordProviderError(issue)
      return path.endsWith('/target-users') ? await res.text() : await res.json()
    } catch (error) {
      if (error instanceof DiscordProviderError) throw error
      throw new DiscordProviderError('network',method==='GET')
    }
  }

  let authenticated=false
  async function guildContext() {
    if (!authenticated) {
      const self=checked(user,await request('/users/@me','auth'),'auth')
      if (self.id!==botId || !self.bot) throw new DiscordProviderError('auth')
      authenticated=true
    }
    const guild=checked(guildData,await request(guildPath,'settings'),'settings')
    if (guild.id!==guildId) throw new DiscordProviderError('settings')
    const roles=new Map(guild.roles.map(r=>[r.id,r]))
    function getRole(id:string) {
      const value=roles.get(id)
      if (!value) throw new DiscordProviderError('role')
      return value
    }
    // A misconfigured staff role would expose every new room to a whole class.
    if (roles.size!==guild.roles.length || team.some(id=>classes.includes(id) || getRole(id).managed))
      throw new DiscordProviderError('role')
    const base=BigInt(getRole(guildId).permissions)
    if (base & staff) throw new DiscordProviderError('role')
    const bot=checked(memberData,await request(guildPath+'/members/'+botId,'auth'),'auth')
    const botRoles=bot.roles.map(getRole)
    const permissions=botRoles.reduce((all,r)=>all|BigInt(r.permissions),base)
    const botAccess=botRoles.find(r=>r.managed && r.tags?.bot_id===botId)
    if (bot.user.id!==botId || !bot.user.bot || bot.pending ||
        (!(permissions & admin) && (!botAccess || (permissions & (manage|readWrite))!==(manage|readWrite))))
      throw new DiscordProviderError('auth')
    return {guild,getRole,base,permissions,botRoleIds:new Set(bot.roles),
      botRoleId:permissions & admin ? undefined : botAccess?.id,validUntil:Date.now()+5000,
      highest:Math.max(0,...botRoles.map(r=>r.position))}
  }

  // Cache the role catalog briefly within one job. Explicit membership checks
  // and all mutations still read the student directly from Discord.
  let last:Awaited<ReturnType<typeof guildContext>>|undefined
  async function context(userId:string,refresh=false) {
    checked(snowflake,userId,'identity')
    if (config.protectedUserIds.includes(userId) || userId===botId) throw new DiscordProviderError('identity')
    if (refresh || !last || last.validUntil<=Date.now()) last=await guildContext()
    if (last.guild.owner_id===userId) throw new DiscordProviderError('identity')
    return last
  }

  let assigned:{userId:string;roleId:string;ctx:Awaited<ReturnType<typeof context>>}|undefined
  function checkClassRole(ctx:Awaited<ReturnType<typeof guildContext>>,roleId:string) {
    if (classes.filter(id=>id===roleId).length!==1 || ids.includes(roleId)) throw new DiscordProviderError('role')
    const target=ctx.getRole(roleId)
    if (target.managed || target.position>=ctx.highest || (BigInt(target.permissions) & unsafeClass))
      throw new DiscordProviderError('role')
  }

  async function student(userId:string,roleId:string) {
    assigned=undefined
    const ctx=await context(userId)
    checkClassRole(ctx,roleId)
    const raw=await request(guildPath+'/members/'+userId,'identity')
    if (raw===unknownMember) return {...ctx,status:'absent' as const}
    const data=checked(memberData,raw,'identity')
    if (data.user.id!==userId || data.user.bot || data.user.system ||
        data.roles.some(id=>team.includes(id) || (BigInt(ctx.getRole(id).permissions) & staff)) ||
        (data.communication_disabled_until && Date.parse(data.communication_disabled_until)>Date.now()))
      throw new DiscordProviderError('identity')
    if (data.roles.some(id=>classes.includes(id) && id!==roleId)) throw new DiscordProviderError('role')
    if (data.pending || (data.pending===undefined && ctx.guild.features.includes('MEMBER_VERIFICATION_GATE_ENABLED')))
      return {...ctx,status:'rules' as const}
    if (!data.roles.includes(roleId)) return {...ctx,status:'member' as const}
    assigned={userId,roleId,ctx}
    return {...ctx,status:'assigned' as const}
  }

  async function checkEntry({base,permissions,botRoleIds}:Awaited<ReturnType<typeof guildContext>>) {
    const entry=checked(channel,await request('/channels/'+entryChannelId,'settings'),'settings')
    const rules=entry.permission_overwrites
    if (entry.id!==entryChannelId || entry.guild_id!==guildId || entry.type!==0 || !rules ||
        new Set(rules.map(o=>o.type+':'+o.id)).size!==rules.length) throw new DiscordProviderError('settings')
    const apply=(bits:bigint,rule?:z.infer<typeof overwrite>)=>
      rule ? (bits & ~BigInt(rule.deny)) | BigInt(rule.allow) : bits
    const everyone=rules.find(o=>o.id===guildId && o.type===0)
    const access=apply(base,everyone)
    if ((access & readWrite)!==read || (access & (invite|createThreads|sendInThreads)))
      throw new DiscordProviderError('settings')
    if (permissions & admin) return

    // Discord combines all matching role overwrites before applying the member
    // overwrite. The bot also needs to fetch invite metadata for this channel.
    let allow=BigInt(0),deny=BigInt(0)
    for (const rule of rules) {
      if (rule.type!==0 || rule.id===guildId || !botRoleIds.has(rule.id)) continue
      allow|=BigInt(rule.allow)
      deny|=BigInt(rule.deny)
    }
    const roles=(apply(permissions,everyone) & ~deny) | allow
    const effective=apply(roles,rules.find(o=>o.type===1 && o.id===botId))
    const required=view|invite|manageChannels
    if ((effective & required)!==required) throw new DiscordProviderError('auth')
  }

  async function checkRecipient(userId:string) {
    await checkEntry(await context(userId,true))
    const recipient=checked(user,await request('/users/'+userId,'identity'),'identity')
    if (recipient.id!==userId || recipient.bot || recipient.system ||
        await request(guildPath+'/members/'+userId,'identity')!==unknownMember) throw new DiscordProviderError('identity')
  }

  function inviteScope(raw:unknown) {
    const data=checked(inviteData,raw,'invite')
    if (data.guild.id!==guildId || (data.guild_id && data.guild_id!==guildId) ||
        data.channel.id!==entryChannelId || (data.inviter && data.inviter.id!==botId))
      throw new DiscordProviderError('invite')
    return data
  }

  async function issueInvite(userId:string) {
    await preflight(checkRecipient(userId))
    const path='/channels/'+entryChannelId+'/invites'
    const data=inviteScope(await request(path,'invite','POST',
      {target_user_ids:[userId],max_age:discordInviteMaxAgeSeconds,max_uses:1,unique:true,temporary:false}))
    const expires=Date.parse(data.expires_at)
    if (expires<=Date.now()) throw new DiscordProviderError('invite')
    // POST may omit invite metadata. Only accept the same code from the channel's
    // metadata-bearing list. This and the CSV check occur AFTER the write.
    let details=data
    if (!metadata.safeParse(data).success) {
      const list=checked(z.array(z.looseObject({code:z.string()}).nullable()),await request(path,'invite'),'invite')
      const matches=list.filter(item=>item?.code===data.code)
      if (matches.length!==1) throw new DiscordProviderError('invite')
      details=inviteScope(matches[0])
    }
    const limits=checked(metadata,details,'invite')
    if (expires!==Date.parse(details.expires_at) || (data.max_age!==undefined && data.max_age!==limits.max_age) ||
        (data.created_at && Date.parse(data.created_at)!==Date.parse(limits.created_at)) ||
        !validInviteWindow(limits.created_at,data.expires_at,limits.max_age))
      throw new DiscordProviderError('invite')
    // Discord returns a one-column CSV. A missing, additional or wrong row blocks delivery.
    const targets=await request('/invites/'+data.code+'/target-users','invite')
    if (typeof targets!=='string' || targets.replace(/\r\n/g,'\n').trimEnd()!=='user_id\n'+userId || expires<=Date.now())
      throw new DiscordProviderError('invite')
    return {code:data.code,createdAt:limits.created_at,expiresAt:new Date(expires).toISOString()}
  }

  async function room(target:RoomTarget,writing=false) {
    const {userId,roleId,marker,name}=target
    if (!marker || !name) throw new DiscordProviderError('room')
    // The worker explicitly verifies membership before and after the room steps.
    // Reuse that evidence for read-only ACL checks, never to authorize creation.
    const current=!writing && assigned?.userId===userId && assigned.roleId===roleId && assigned.ctx.validUntil>Date.now()
      ? assigned.ctx : await student(userId,roleId)
    if ('status' in current && current.status!=='assigned') throw new DiscordProviderError('room')
    const {botRoleId}=current
    const allow=String(readWrite),roles=botRoleId?[...team,botRoleId]:team
    const acl=[
      {id:guildId,type:0,allow:'0',deny:String(view)},
      ...roles.map(id=>({id,type:0,allow,deny:'0'})),
      // Explicit member denies override broad permissions inherited from other roles.
      {id:userId,type:1,allow,deny:String(studentRoomDeny)},
    ]
    // A legacy or edited ACL needs staff review. Never rewrite an existing room.
    function matches(c:z.infer<typeof channel>,parent=categoryId) {
      const actual=c.permission_overwrites
      return c.guild_id===guildId && c.type===0 && c.parent_id===parent && c.topic===marker &&
        actual?.length===acl.length && acl.every(w=>actual.some(a=>a.id===w.id && a.type===w.type &&
          a.allow===w.allow && a.deny===w.deny))
    }
    return {matches,acl}
  }

  // Get Guild Channels excludes threads. Categories and voice channels count
  // toward the server's 500 channels, and all children count toward each 50.
  async function inventory(categoryIds:string[]) {
    const all=checked(z.array(channel),await request(guildPath+'/channels','room'),'room')
    if (!categoryIds.length || new Set(categoryIds).size!==categoryIds.length ||
        new Set(all.map(c=>c.id)).size!==all.length || all.some(c=>c.guild_id!==guildId))
      throw new DiscordProviderError('room')
    const serverRemaining=Math.max(0,500-all.length)
    const categories=categoryIds.map(id=>{
      if (!all.some(c=>c.id===id && c.type===4)) throw new DiscordProviderError('room')
      return {categoryId:id,remaining:Math.max(0,50-all.filter(c=>c.parent_id===id).length)}
    })
    return {all,serverRemaining,categories}
  }

  async function find(target:RoomTarget,policy:Awaited<ReturnType<typeof room>>,creating=false) {
    const {all,serverRemaining,categories}=await inventory([categoryId])
    const candidates=all.filter(c=>c.topic===target.marker || c.name===target.name)
    if (candidates.length>1 || (candidates.length && !policy.matches(candidates[0])))
      throw new DiscordProviderError('room')
    // Another intake may have taken the last slot since planning. No POST
    // has been made, so the next attempt can safely choose another category.
    if (creating && !candidates.length && (!serverRemaining || !categories[0].remaining))
      throw new DiscordProviderError('room',true,15,true)
    return candidates[0]?.id ?? null
  }

  return {
    async inspectServer(categoryIds) {
      const ctx=await guildContext()
      for (const roleId of classes) checkClassRole(ctx,roleId)
      await checkEntry(ctx)
      const {serverRemaining,categories}=await inventory(categoryIds)
      return {serverRemaining,categories}
    },
    async planRoom(target,categoryIds) {
      await context(target.userId)
      const {all,serverRemaining,categories}=await inventory(categoryIds)
      const candidates=all.filter(c=>c.topic===target.marker || c.name===target.name)
      if (candidates.length) {
        const match=candidates[0],parent=match.parent_id
        if (candidates.length!==1 || !parent || !categoryIds.includes(parent) ||
            !(await room(target)).matches(match,parent)) throw new DiscordProviderError('room')
        return parent
      }
      const slot=categories.find(c=>c.remaining>0)
      if (!slot || !serverRemaining) throw new DiscordProviderError('room',true,60,true)
      return slot.categoryId
    },
    async member(userId,roleId) { return (await student(userId,roleId)).status },
    invite:issueInvite,
    async addRole(userId,roleId) {
      const {status}=await preflight(student(userId,roleId))
      if (status==='assigned') return
      if (status!=='member') throw new DiscordProviderError('identity')
      await request(guildPath+'/members/'+userId+'/roles/'+roleId,'role','PUT')
    },
    async findRoom(target) { return find(target,await room(target)) },
    async createRoom(target) {
      const policy=await preflight(room(target,true))
      const existing=await preflight(find(target,policy,true))
      if (existing) return existing
      const created=checked(channel,await request(guildPath+'/channels','room','POST',{
        type:0,parent_id:categoryId,name:target.name,topic:target.marker,permission_overwrites:policy.acl,
      }),'room')
      if (!policy.matches(created)) throw new DiscordProviderError('room')
      return created.id
    },
    async verifyRoom(target,id) {
      checked(snowflake,id,'room')
      const policy=await room(target)
      const current=checked(channel,await request('/channels/'+id,'room'),'room')
      return current.id===id && policy.matches(current)
    },
  }
}

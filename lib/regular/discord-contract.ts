export const discordInviteMaxAgeSeconds=900
const clockSkewMs=5000

// Measure lifetime on Discord's clock. A small difference between machines
// can put created_at just ahead of the worker, but never extend expires_at.
export function validInviteWindow(createdAt:string,expiresAt:string,maxAge=discordInviteMaxAgeSeconds) {
  const created=Date.parse(createdAt),expires=Date.parse(expiresAt),now=Date.now()
  return Number.isInteger(maxAge) && maxAge>0 && maxAge<=discordInviteMaxAgeSeconds &&
    created<=now+clockSkewMs && expires>now && expires>created && expires-created<=maxAge*1000
}

export interface DiscordConfig {
  guildId:string
  botId:string
  categoryId:string
  entryChannelId:string
  coachRoleId:string
  ascenderRoleId:string
  classRoles:Record<string,string>
  protectedUserIds:string[]
}
export interface RoomTarget {
  userId:string
  roleId:string
  marker:string
  name:string
}
export interface DiscordPort {
  inspectServer(categoryIds:string[]):Promise<{
    serverRemaining:number
    categories:{categoryId:string;remaining:number}[]
  }>
  planRoom(target:RoomTarget,categoryIds:string[]):Promise<string>
  member(userId:string,roleId:string):Promise<'absent'|'rules'|'member'|'assigned'>
  invite(userId:string):Promise<{code:string;createdAt:string;expiresAt:string}>
  addRole(userId:string,roleId:string):Promise<void>
  findRoom(target:RoomTarget):Promise<string|null>
  createRoom(target:RoomTarget):Promise<string>
  verifyRoom(target:RoomTarget,id:string):Promise<boolean>
}
export type DiscordIssue='identity'|'role'|'invite'|'room'|'auth'|'network'|'settings'
export class DiscordProviderError extends Error {
  constructor(readonly code:DiscordIssue,readonly retryable=false,readonly retrySeconds=60,
    readonly beforeWrite=false) {
    super(code)
  }
}
export class DiscordFlowError extends Error {
  constructor(readonly code:'invalid'|'conflict'|'disabled'|'wait') {super(code)}
}
export interface DiscordView {
  card?:{status:'waiting'|'missing'|'review'|'submitted';shipping:'pickup'|'pending'|'incomplete'|'provided'}
  notionUrl?:string
  cardUrl?:string
  status:'login'|'confirm'|'checking'|'invite'|'rules'|'creating'|'ready'|'review'
  classLabel:string
  lms:'pending'|'running'|'review'|'done'|'manual'|null
  account?:{id:string;username:string}
  confirmation?:string
  inviteUrl?:string
  expiresAt?:string
  roomUrl?:string
}

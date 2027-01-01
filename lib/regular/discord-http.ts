import { createHash, randomBytes } from 'node:crypto'
import { z } from 'zod'
import { withAutomationClient } from '../daechion/database'
import type { LedgerClient } from '../daechion/ledger'
import { readRegularBody, sameSite } from './admin-http'
import { DiscordFlowError } from './discord-contract'
import { studentFollowup,type FollowupOptions } from './followup'
import { safeCardUrl, safeNotionUrl } from './welcome-links'
import { guideVersion, rosterVersion } from './welcome-readiness'
import {
  beginDiscordResume, consumeDiscordResume, finishDiscordResume,
  beginDiscord, checkDiscord, confirmDiscord, consumeDiscordState, finishDiscord, openDiscord, readDiscord, requireRoster,
} from './discord-store'

interface DiscordWebPorts extends FollowupOptions {
  enabled:boolean
  recovery?:boolean
  reissue?:boolean
  loginOnly?:boolean
  origin:string
  sheetId:string
  clientId:string
  clientSecret:string
  run:typeof withAutomationClient
  fetch:typeof fetch
}

export function discordWebPorts(env=process.env):DiscordWebPorts {
  return {
    enabled:env.REGULAR27_DISCORD_ENABLED==='true',
    recovery:env.REGULAR27_DISCORD_RECOVERY_ENABLED==='true',
    reissue:env.REGULAR27_DISCORD_REISSUE_ENABLED==='true',
    loginOnly:env.REGULAR27_DISCORD_LOGIN_ONLY==='true',
    followup:env.REGULAR27_FOLLOWUP_ENABLED==='true',
    notionUrl:env.REGULAR27_WELCOME_GUIDE_REVIEWED==='true'?env.REGULAR27_WELCOME_NOTION_URL:undefined,
    cardUrl:env.REGULAR27_CARD_URL,
    origin:env.REGULAR27_ORIGIN ?? '',
    sheetId:env.REGULAR27_SHEET_ID ?? '',
    clientId:env.REGULAR27_DISCORD_CLIENT_ID ?? '',
    clientSecret:env.REGULAR27_DISCORD_CLIENT_SECRET ?? '',
    run:withAutomationClient, fetch,
  }
}

const discord='https://discord.com'
const callbackPath='/api/regular/discord/callback'
const sessionName='__Host-regular27_discord'
// The prefix cannot occur in a normal base64url state. A failed resume must
// never fall back to the first-time login path or a different student's tab.
const resumePrefix='r.'
const hash=(value:string)=>createHash('sha256').update(value).digest('base64url')
// A slow response from a previous tab must not clear a more recent login's verifier.
const verifierName=(state:string)=>'__Host-regular27_pkce_'+hash(state).slice(0,16)
const opaque=z.string().regex(/^[A-Za-z0-9_-]{43}$/)
const snowflake=z.string().regex(/^[1-9]\d{16,19}$/)
const input=z.discriminatedUnion('action',[
  z.strictObject({action:z.literal('readiness'),guide:opaque,roster:opaque}),
  z.strictObject({action:z.literal('open'),token:opaque}),
  z.strictObject({action:z.literal('status')}),
  z.strictObject({action:z.literal('resume')}),
  z.strictObject({action:z.literal('login')}),
  z.strictObject({action:z.literal('confirm'),userId:snowflake,confirmation:opaque}),
  z.strictObject({action:z.literal('check')}),
])
const headers={
  'Cache-Control':'private, no-store', 'Referrer-Policy':'no-referrer',
  'X-Robots-Tag':'noindex, nofollow', 'X-Content-Type-Options':'nosniff',
}
const json=(body:unknown,status=200)=>Response.json(body,{headers,status})
const error=(message:string,status:number)=>json({error:message},status)
const disabled=()=>error('현재 디스코드 연결을 준비 중입니다.',404)
const invalid=(recovery?:boolean)=>error(recovery
  ?'연결 시간이 지났거나 이미 사용한 링크입니다. 연결한 디스코드 계정으로 이어가거나 새 링크를 요청해 주세요.'
  :'연결 시간이 지났거나 이미 사용한 링크입니다. 가장 최근 알림톡으로도 열리지 않으면 학원에 재발급을 요청해 주세요.',401)

export function configured(ports:DiscordWebPorts) {
  return ports.enabled && !!ports.sheetId.trim() && snowflake.safeParse(ports.clientId).success &&
    /^\S+$/.test(ports.clientSecret) && ports.origin.startsWith('https://') &&
    URL.canParse(ports.origin) && new URL(ports.origin).origin===ports.origin
}

function run<T>(ports:DiscordWebPorts,fn:(db:LedgerClient)=>Promise<T>) {
  return ports.run(async db=>{
    await requireRoster(db,ports.sheetId)
    return fn(db)
  })
}

// Lax allows the top-level GET from Discord. All other actions require a same-origin JSON POST.
function setCookie(response:Response,name:string,value:string,seconds:number) {
  response.headers.append('Set-Cookie',`${name}=${value}; Path=/; Max-Age=${seconds}; HttpOnly; Secure; SameSite=Lax`)
  return response
}

function cookie(request:Request,name:string) {
  const matches=request.headers.get('cookie')?.split(';').map(x=>x.trim()).filter(x=>x.startsWith(name+'='))
  if (matches?.length!==1) return
  return opaque.safeParse(matches[0].slice(name.length+1)).data
}

function authorize(ports:DiscordWebPorts,state:string,verifier=randomBytes(32).toString('base64url')) {
  const params=new URLSearchParams({
    response_type:'code',client_id:ports.clientId,scope:'identify',prompt:'consent',
    redirect_uri:ports.origin+callbackPath,state,
    code_challenge_method:'S256',code_challenge:hash(verifier),
  })
  return setCookie(json({url:discord+'/oauth2/authorize?'+params}),verifierName(state),verifier,600)
}

export async function discordStudent(request:Request,ports:DiscordWebPorts) {
  try {
    if (!configured(ports)) return disabled()
    if (request.method!=='POST') return error('지원하지 않는 요청입니다.',405)
    const site=request.headers.get('sec-fetch-site')
    if (!sameSite(request,ports.origin) || (site!==null && site!=='same-origin'))
      return error('요청 출처를 확인해 주세요.',403)
    if (new URL(request.url).search) return error('알림톡에서 연결 링크를 다시 열어 주세요.',400)
    const body=await readRegularBody(request,1024)
    if ('failure' in body) return error('연결 요청 형식과 크기를 확인해 주세요.',body.failure.status)
    const parsed=input.safeParse(body.data)
    if (!parsed.success) return error('연결 요청 내용을 확인해 주세요.',400)
    const data=parsed.data
    // In the isolated staff login rehearsal, never bind the account or enqueue
    // a membership check, even with a valid callback and confirmation token.
    if (ports.loginOnly && (data.action==='confirm' || data.action==='check'))
      return error('로그인 검수 중에는 학생 계정 연결과 입장 확인을 진행할 수 없습니다.',403)
    if (data.action==='readiness') {
      const reissue=request.headers.get('X-Regular-Reissue')==='1'
      if (reissue && !(ports.recovery && ports.reissue)) return disabled()
      const notionUrl=safeNotionUrl(ports.notionUrl)
      if (!ports.followup || !notionUrl || !safeCardUrl(ports.cardUrl) ||
          data.guide!==guideVersion({...ports,notionUrl})) return disabled()
      const ready=await run(ports,async db=>{
        if (data.roster!==await rosterVersion(db,ports.sheetId)) return false
        // Validate the student read path without issuing a link or opening a session.
        await db.query(`SELECT e.lms_state,c.shipping,d.generation,s.session_hash
          FROM regular27.discord_eligible e JOIN regular27.card_board c USING(registration_id)
          JOIN regular27.discord_links d USING(registration_id)
          JOIN regular27.discord_sessions s USING(registration_id,generation) LIMIT 0`)
        if (reissue) await db.query('SELECT receipt_id FROM regular27.discord_reissues LIMIT 0')
        return true
      })
      if (!ready) return disabled()
      return new Response(null,{status:204,headers:{...headers,'X-Regular-Welcome':'ready-v1',
        ...(reissue?{'X-Regular-Reissue':'ready-v1'}:{})}})
    }
    if (data.action==='open') {
      const {session,view}=await run(ports,async db=>{
        const opened=await openDiscord(db,data.token)
        return {session:opened.session,view:await studentFollowup(db,opened.session,opened.view,ports)}
      })
      return setCookie(json(view),sessionName,opaque.parse(session),86400)
    }
    if (data.action==='resume') {
      if (!ports.recovery) return disabled()
      const verifier=randomBytes(32).toString('base64url')
      const {state,session}=await run(ports,db=>beginDiscordResume(db,verifier))
      // Rotate the browser cookie *before* leaving the page. A late callback
      // can only authorize its own cookie, never replace a newer tab's cookie.
      return setCookie(authorize(ports,resumePrefix+state,verifier),sessionName,session,86400)
    }
    const session=cookie(request,sessionName)
    if (!session) return invalid(ports.recovery)
    switch (data.action) {
      case 'login': return authorize(ports,opaque.parse(await run(ports,db=>beginDiscord(db,session))))
      case 'status':
      case 'confirm':
      case 'check': return json(await run(ports,async db=>{
        const view=data.action==='confirm'?await confirmDiscord(db,session,data.userId,data.confirmation):
          data.action==='check'?await checkDiscord(db,session):await readDiscord(db,session)
        return studentFollowup(db,session,view,ports)
      }))
    }
  } catch (e) {
    if (e instanceof DiscordFlowError) {
      if (e.code==='invalid') return invalid(ports.recovery)
      if (e.code==='disabled') return disabled()
      if (e.code==='conflict') return error('계정이나 연결 상태가 바뀌었습니다. 새로고침 후 계정과 반을 다시 확인해 주세요.',409)
      if (e.code==='wait') {
        const response=error('5초 뒤에 입장을 다시 확인해 주세요.',429)
        response.headers.set('Retry-After','5')
        return response
      }
    }
    return error('연결 상태를 확인하지 못했습니다. 잠시 후 다시 시도해 주세요.',503)
  }
}

const profile=z.object({
  id:snowflake,username:z.string().trim().min(2).max(64),
  bot:z.literal(false).optional(),system:z.literal(false).optional(),
})
const noCache={cache:'no-store',redirect:'error',referrerPolicy:'no-referrer'} as const
async function identify(ports:DiscordWebPorts,code:string,verifier:string) {
  const auth='Basic '+Buffer.from(ports.clientId+':'+ports.clientSecret).toString('base64')
  const agent='DiscordBot ('+ports.origin+', 1.0)'
  const post=(path:string,params:Record<string,string>,timeout:number)=>ports.fetch(discord+'/api/oauth2/token'+path,{
    ...noCache, method:'POST', signal:AbortSignal.timeout(timeout), body:new URLSearchParams(params),
    headers:{Authorization:auth,'Content-Type':'application/x-www-form-urlencoded','User-Agent':agent},
  })
  const response=await post('',{
    grant_type:'authorization_code',code,code_verifier:verifier,redirect_uri:ports.origin+callbackPath,
  },8000)
  if (!response.ok) throw Error('DISCORD_TOKEN')
  const token=z.object({access_token:z.string().min(1).max(4096),token_type:z.string(),scope:z.string()})
    .parse(await response.json())
  try {
    if (token.token_type!=='Bearer' || token.scope!=='identify') throw Error('DISCORD_SCOPE')
    const me=await ports.fetch(discord+'/api/v10/users/@me',{
      ...noCache, signal:AbortSignal.timeout(8000),
      headers:{Authorization:'Bearer '+token.access_token,'User-Agent':agent,'Content-Type':'application/json'},
    })
    if (!me.ok) throw Error('DISCORD_ACCOUNT')
    const {id,username}=profile.parse(await me.json())
    return {id,username}
  } finally {
    // This dedicated login app needs no ongoing access. Never persist either OAuth token.
    try {await post('/revoke',{token:token.access_token,token_type_hint:'access_token'},2500)}
    catch { /* A failed revocation must not replay the authorization code. */ }
  }
}

type AuthResult=''|'failed'|'cancelled'|'resume-failed'|'resume-cancelled'|'unlinked'
function redirect(result:AuthResult) {
  const location='/regular/discord'+(result ? '?auth='+result : '')
  return new Response(null,{status:303,headers:{...headers,Location:location}})
}

export async function discordCallback(request:Request,ports:DiscordWebPorts) {
  let consumedCookie=''
  const query=new URL(request.url).searchParams
  const states=query.getAll('state')
  const resume=states.some(state=>state.startsWith(resumePrefix))
  const failed=resume?'resume-failed':'failed'
  let result:AuthResult=failed
  try {
    if (request.method!=='GET' || !configured(ports) || (resume&&!ports.recovery)) return redirect(failed)
    const session=cookie(request,sessionName)
    if (!session || states.length!==1) return redirect(failed)
    const state=resume?states[0].slice(resumePrefix.length):states[0]
    if (!opaque.safeParse(state).success) return redirect(failed)
    const name=verifierName(states[0])
    const verifier=cookie(request,name)
    if (!verifier) return redirect(failed)
    // Commit one-time state before any Discord network I/O. Resume never
    // accepts a student identifier or registration from the browser.
    const ticket=await run(ports,async db=>resume
      ? {resume:true as const,expiresAt:await consumeDiscordResume(db,session,state,verifier)}
      : {resume:false as const,attempt:await consumeDiscordState(db,session,state)})
    consumedCookie=name
    const errors=query.getAll('error'),codes=query.getAll('code')
    if (query.getAll('iss').length===1 && query.get('iss')===discord) {
      if (errors.length===1 && errors[0]==='access_denied' && !codes.length)
        result=resume?'resume-cancelled':'cancelled'
      if (!errors.length && codes.length===1 && /^[\x21-\x7e]{1,512}$/.test(codes[0])) {
        const account=await identify(ports,codes[0],verifier)
        if (ticket.resume) {
          const linked=await run(ports,db=>finishDiscordResume(db,session,ticket.expiresAt,account))
          result=linked?'':'unlinked'
        } else {
          await run(ports,db=>finishDiscord(db,session,ticket.attempt,account))
          result=''
        }
      }
    }
  } catch { result=failed }
  const response=redirect(result)
  return consumedCookie ? setCookie(response,consumedCookie,'',0) : response
}

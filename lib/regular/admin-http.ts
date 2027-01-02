import type {LedgerClient} from '../daechion/ledger'
import {adminBoard, adminClasses, confirmOnsite, GuardianMismatch, IntakeError} from './ledger'
import {RegularPolicyError} from './policy'
import { z } from 'zod'
import { DiscordFlowError } from './discord-contract'
import { issueDiscord, requireRoster, withDiscordBoard } from './discord-store'
import { withFollowupBoard } from './followup'
import { recheckDiscordRoom, setRecoveryPaused, withRecoveryBoard } from './recovery-admin'
import { editDetails, editRegistration, EditError } from './admin-edits'
import { closedDetails, correctClosed } from './closed-edit'

export interface AdminPorts {
  enabled:boolean
  allowHiddenStaff?:boolean
  discordSheet?:string
  followup?:boolean
  recovery?:boolean
  rosterSheet?:string
  origin:string
  authed():Promise<boolean>
  run<T>(fn:(db:LedgerClient)=>Promise<T>):Promise<T>
}
const json=(data:unknown,status=200)=>Response.json(data,{status,headers:{
  'Cache-Control':'private, no-store', 'X-Robots-Tag':'noindex, nofollow',
}})
const error=(text:string,status:number)=>json({error:text},status)
const errors={
  NOT_READY:'기존 재원생 명단을 먼저 확인해 주세요.',
  INVALID_KEY:'입력 내용을 다시 확인해 주세요.',
  CLASS_CHANGED:'수업 설정이 변경됐습니다. 목록을 새로고침해 주세요.',
  IDENTITY_REVIEW:'기존 명단과 정보가 겹칩니다. 학생과 보호자 연락처를 대조해 주세요.',
  ALREADY_REGISTERED:'이번 정규과정에 이미 접수된 학생입니다. 기존 등록 내역을 확인해 주세요.',
  REPLAY_CONFLICT:'이전 요청과 내용이 다릅니다. 이미 저장된 내역을 먼저 확인해 주세요.',
  BILL_REVIEW:'홈페이지 청구가 진행 중일 수 있습니다. 기존 청구 내역을 확인해 주세요.',
  CHECK_DATE:'수납일을 오늘 또는 이전 날짜로 입력해 주세요.',
  PAYMENT_REVIEW:'수납 내역 확인이 필요합니다.',
  PAYER_BUSY:'동일한 청구 수신 번호로 신청이 집중됐습니다.',
}
export function sameSite(request: Request,origin:string) {
  if (!origin || request.headers.get('origin')!==origin) return false
  try {
    const u=new URL(origin)
    return u.origin===origin && (u.protocol==='https:'||
      (u.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(u.hostname)))
  } catch {return false}
}

export async function readRegularBody(request:Request, maxBytes=8192):Promise<{data: unknown} | {failure:Response}> {
  if(request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()!=='application/json')
    return {failure:error('입력 형식을 확인해 주세요.',415)}
  const stream=request.body?.getReader()
  if(!stream)return {failure:error('입력 내용이 없습니다.',400)}
  const chunks:Uint8Array[]=[]
  let bytes=0
  for(;;){
    const part=await stream.read()
    if(part.done)break
    bytes+=part.value.length
    if(bytes>maxBytes){await stream.cancel();return {failure:error('입력 내용이 너무 깁니다.',413)}}
    chunks.push(part.value)
  }
  try {return {data: JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)))}}
  catch{return {failure:error('입력 형식을 확인해 주세요.',400)}}
}

export async function regularAdmin(request:Request,ports:AdminPorts) {
  try {
    if(!ports.enabled) return error('정규반 등록을 준비 중입니다.',404)
    if(!await ports.authed()) return error('관리자 로그인이 필요합니다.',401)
    const params=new URL(request.url).searchParams
    const ids=params.getAll('id')
    if(request.method==='GET' && params.has('view')){
      if(ids.length===1 && params.getAll('view').length===1 && params.get('view')==='closed')
        return json(await ports.run(db=>closedDetails(db,ids[0])))
      if(ids.length || params.getAll('view').length!==1 || params.get('view')!=='classes')
        return error('등록 조회 범위를 확인해 주세요.',400)
      return json(await ports.run(db=>adminClasses(db,ports.allowHiddenStaff)))
    }
    if(request.method==='GET' && ids.length){
      if(ids.length!==1)return error('한 건씩 조회해 주세요.',400)
      return json(await ports.run(db=>editDetails(db,ids[0])))
    }
    if(request.method==='GET') return json(await ports.run(async db=>{
      const board=await adminBoard(db,ports.allowHiddenStaff)
      if (!ports.discordSheet && !ports.followup) return board
      let registrations:Record<string,unknown>[]=board.registrations
      const flags:{discordUnavailable?:boolean;followupUnavailable?:boolean;recoveryUnavailable?:boolean}={}
      try {
        await requireRoster(db,ports.discordSheet??ports.rosterSheet)
      } catch {
        return {...board,discordUnavailable:true,...(ports.followup?{followupUnavailable:true}:{})}
      }
      // A partial rollout must not hide the payment or Discord controls.
      if (ports.discordSheet) {
        try {registrations=await withDiscordBoard(db,registrations)}
        catch {flags.discordUnavailable=true}
      } else flags.discordUnavailable=true
      if (ports.followup) {
        try {registrations=await withFollowupBoard(db,registrations)}
        catch {flags.followupUnavailable=true}
      }
      if (ports.discordSheet && ports.recovery) {
        try {registrations=await withRecoveryBoard(db,registrations)}
        catch {flags.recoveryUnavailable=true}
      }
      return {...board,...flags,registrations}
    }))
    if(request.method!=='POST' && request.method!=='PATCH')return error('지원하지 않는 요청입니다.',405)
    if(!sameSite(request,ports.origin))return error('요청 출처를 확인할 수 없습니다.',403)
    const body=await readRegularBody(request)
    if('failure' in body)return body.failure
    const input=body.data
    const key=request.headers.get('Idempotency-Key')??''
    if(request.method==='PATCH'){
      if(input && typeof input==='object' && 'action' in input && input.action==='correctClosed')
        return json(await ports.run(c=>correctClosed(c,key,input)))
      return json(await ports.run(c=>editRegistration(c,key,input)))
    }
    const result=await ports.run(c=>confirmOnsite(c,key,input,Date.now(),ports.allowHiddenStaff))
    return json(result,result.duplicate?200:201)
  }catch(e){
    if(e instanceof GuardianMismatch)return json({
      guardianReview:e.review,previousGuardian:e.previous,
      error:'홈페이지 신청과 보호자 번호가 다릅니다. 학생에게 확인한 뒤 변경해 주세요.',
    },409)
    if(e instanceof EditError)return error(e.message,e.status)
    if(e instanceof RegularPolicyError)return error(e.message,e.code==='OFFER_UNAVAILABLE'?409:400)
    if(e instanceof IntakeError)return error(errors[e.code],e.code==='NOT_READY'?503:['INVALID_KEY','CHECK_DATE'].includes(e.code)?400:409)
    return error('등록 기록을 확인할 수 없습니다. 잠시 후 같은 요청으로 다시 확인해 주세요.',503)
  }
}

const linkRequest=z.strictObject({
  registrationId:z.uuidv4(),studentKey:z.string().regex(/^R27-\d{3,10}$/),reissue:z.boolean(),
})
const recheckRequest=z.union([
  linkRequest.omit({reissue:true}).extend({recheck:z.literal(true)}),
  linkRequest.omit({reissue:true}).extend({resumeSetup:z.literal(true)}),
])
const pauseRequest=linkRequest.omit({reissue:true}).extend({paused:z.boolean(),beforeIssue:z.literal(true).optional()})

export async function regularDiscordAdmin(request:Request,ports:AdminPorts) {
  try {
    if (!ports.enabled || !ports.discordSheet || !ports.origin.startsWith('https://'))
      return error('디스코드 연결을 준비 중입니다.',404)
    if (!await ports.authed()) return error('관리자 로그인이 필요합니다.',401)
    if (request.method!=='POST' && !(request.method==='PATCH' && ports.recovery))
      return error('지원하지 않는 요청입니다.',405)
    if (!sameSite(request,ports.origin)) return error('요청 출처를 확인할 수 없습니다.',403)
    const body=await readRegularBody(request)
    if ('failure' in body) return body.failure
    if (request.method==='PATCH') {
      const recheck=recheckRequest.safeParse(body.data)
      if(recheck.success){
        await ports.run(async db=>{
          await requireRoster(db,ports.discordSheet)
          await recheckDiscordRoom(db,recheck.data.registrationId,recheck.data.studentKey,'resumeSetup' in recheck.data)
        })
        return json({recheck:true})
      }
      const input=pauseRequest.safeParse(body.data)
      if (!input.success) return error('학생과 연결 상태를 다시 확인해 주세요.',400)
      const {registrationId,studentKey,paused}=input.data
      await ports.run(async db=>{
        await requireRoster(db,ports.discordSheet)
        await setRecoveryPaused(db,registrationId,studentKey,paused,input.data.beforeIssue)
      })
      return json({paused})
    }
    const data=linkRequest.safeParse(body.data)
    if (!data.success) return error('등록 번호와 학생 관리번호를 확인해 주세요.',400)
    const {registrationId,studentKey,reissue}=data.data
    const link=await ports.run(async db=>{
      await requireRoster(db,ports.discordSheet)
      return issueDiscord(db,registrationId,studentKey,reissue)
    })
    return json({url:ports.origin+'/regular/discord#link='+link.token,expiresAt:link.expiresAt},201)
  } catch (e) {
    if (request.method==='PATCH') {
      if (e instanceof DiscordFlowError && e.code==='conflict')
        return error('알림톡 발송이나 디스코드 처리가 진행 중입니다. 잠시 후 다시 확인해 주세요.',409)
      return error('연결 상태를 변경하지 못했습니다. 명단을 새로고침해 주세요.',e instanceof DiscordFlowError?409:503)
    }
    if (e instanceof DiscordFlowError && e.code==='conflict')
      return error('이미 발급 상태가 변경됐습니다. 등록 내역을 새로고침해 주세요.',409)
    if (e instanceof DiscordFlowError && e.code==='invalid')
      return error('수강이 확정된 정규반 등록 건을 확인해 주세요.',409)
    return error('링크 발급을 확인할 수 없습니다. 등록 내역을 다시 확인해 주세요.',503)
  }
}

import {z} from 'zod'
import {solapiAuth,submitAlimtalk} from './alimtalk'
import type {AlertInput,OperatorSender} from './alert-dispatch'

// SOLAPI requires every variable to be populated. The second approved format
// keeps the guardian line blank without a placeholder or a made-up number.
export const operatorTexts={
  "registration": "수리논술 신규생 등록 완료.\n\n학생이름: #{학생이름}\n\n수강 캠퍼스: #{수강캠퍼스}\n\n학생 번호: #{학생번호}\n\n보호자 번호: #{보호자번호}",
  "noGuardian": "수리논술 신규생 등록 완료.\n\n학생이름: #{학생이름}\n\n수강 캠퍼스: #{수강캠퍼스}\n\n학생 번호: #{학생번호}\n\n보호자 번호:",
  "error": "수리논술 정규반 등록 처리 확인이 필요합니다.\n\n학생이름: #{학생이름}\n수강 캠퍼스: #{수강캠퍼스}\n학생 번호 끝 4자리: #{번호끝자리}\n\n처리 단계: #{처리단계}\n확인 사유: #{확인사유}\n\n홈페이지 관리자 화면에서 해당 학생의 등록 내역을 확인해 주세요."
} as const

export const verificationText='[박교준 수리논술] 운영 알림 수신 번호 확인\n\n인증번호는 #{인증번호}입니다.\n5분 이내에 홈페이지 관리자 화면에 입력해 주세요.\n요청하지 않았다면 이 메시지를 무시해 주세요.'

const id=z.string().regex(/^[A-Za-z0-9_-]{1,120}$/)
const config=z.object({
  apiKey:z.string().regex(/^[^\s,]+$/),apiSecret:z.string().regex(/^\S+$/),pfId:id,
  templates:z.object({registration:id,noGuardian:id,error:id}).refine(v=>new Set(Object.values(v)).size===3)
})
const template=z.object({
  templateId:id,channelId:id,status:z.literal('APPROVED'),content:z.string(),
  messageType:z.literal('BA'),buttons:z.array(z.unknown()).length(0),
})
const mobile=/^01[0-9]{9}$/
const format=(n:string)=>n.replace(/^(\d{3})(\d{4})(\d{4})$/,'$1-$2-$3')
export function alertFields({candidate:c}:AlertInput){
  const base:Record<string,string>={'#{학생이름}':c.studentName,'#{수강캠퍼스}':c.campus}
  if(c.stage==='cardSync'){
    return {'#{학생이름}':'학생카드 전체','#{수강캠퍼스}':'전체','#{번호끝자리}':'해당 없음',
      '#{처리단계}':c.stageLabel,'#{확인사유}':c.reason}
  }
  if(c.kind==='error'){
    base['#{번호끝자리}']=c.studentPhone.slice(-4)
    base['#{처리단계}']=c.stageLabel
    base['#{확인사유}']=c.reason
  }else{
    base['#{학생번호}']=format(c.studentPhone)
    if(c.guardianPhone)base['#{보호자번호}']=format(c.guardianPhone)
  }
  return base
}
export function operatorAlimtalk(settings:z.input<typeof config>,request:typeof fetch=fetch) {
  const parsed=config.safeParse(settings)
  if(!parsed.success)throw Error('OPERATOR_ALIMTALK_CONFIG_REQUIRED')
  const {templates,pfId}=parsed.data
  // Refresh the sendable list, so approval can take effect without a redeploy.
  return async function inspect():Promise<OperatorSender>{
    const response=await request('https://api.solapi.com/kakao/v2/templates/sendable',{
      method:'GET',cache:'no-store',redirect:'error',signal:AbortSignal.timeout(10000),
      headers:{Authorization:solapiAuth(parsed.data)}
    })
    if(!response.ok)throw Error('OPERATOR_TEMPLATE_CHECK_FAILED')
    const data=await response.json()
    const available=Object.values(data?.templateList??data??{}).flatMap(item=>{
      const result=template.safeParse(item)
      return result.success&&result.data.channelId===pfId?[result.data]:[]
    })
    const valid=(key:keyof typeof templates)=>available.some(t=>t.templateId===templates[key]&&
      t.content.replace(/\r\n/g,'\n').trim()===operatorTexts[key])
    const ready={registration:valid('registration')&&valid('noGuardian'),error:valid('error')}
    const verification=available.filter(t=>t.content.replace(/\r\n/g,'\n').trim()===verificationText)
    return {ready,
      sendCode:verification.length===1 ? async(phone,receiptId,code)=>{
        if(!/^010\d{8}$/.test(phone)||!/^\d{6}$/.test(code)||!z.uuidv4().safeParse(receiptId).success)
          return {accepted:false}
        return submitAlimtalk({...parsed.data,request},verification[0].templateId,receiptId,phone,{'#{인증번호}':code})
      } : undefined,
      async send(input){
      const {candidate:c,phone,receiptId}=input
      if(!ready[c.kind]||!/^010\d{8}$/.test(phone)||!mobile.test(c.studentPhone)||
        (c.kind==='registration'&&c.guardianPhone&&!mobile.test(c.guardianPhone))||
        !z.uuidv4().safeParse(receiptId).success)return {accepted:false}
      const key=c.kind==='error'?'error':c.guardianPhone?'registration':'noGuardian'
      const fields=alertFields(input)
      if(Object.values(fields).some(v=>!v?.trim()||v.length>200||/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|#\{|https?:\/\//iu.test(v)))
        return {accepted:false}
      return submitAlimtalk({...parsed.data,request},templates[key],receiptId,phone,fields)
    }}
  }
}

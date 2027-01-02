import {z} from 'zod'
import {readRegularBody,sameSite,type AdminPorts} from './admin-http'
import {requestBillClosure} from './bill-closure'

const text=(max:number)=>z.string().trim().min(1).max(max).regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u)
const schema=z.strictObject({
  requestKey:z.uuidv4(),registrationId:z.uuidv4(),billId:z.string().regex(/^8\d{19}$/),
  checkedBy:text(60),reason:text(240),confirmedUnpaid:z.literal(true),
})
const json=(body:unknown,status:number)=>Response.json(body,{status,headers:{
  'Cache-Control':'private, no-store','X-Robots-Tag':'noindex, nofollow',
}})

export async function regularBillClosure(request:Request,ports:AdminPorts) {
  try {
    if(!ports.enabled)return json({error:'정규반 등록을 준비 중입니다.'},404)
    if(!await ports.authed())return json({error:'관리자 로그인이 필요합니다.'},401)
    if(request.method!=='POST')return json({error:'지원하지 않는 요청입니다.'},405)
    if(!sameSite(request,ports.origin))return json({error:'요청 출처를 확인해 주세요.'},403)
    const body=await readRegularBody(request,2048)
    if('failure' in body)return body.failure
    const input=schema.safeParse(body.data)
    if(!input.success)return json({error:'미수납 확인, 확인자와 사유를 모두 입력해 주세요.'},400)
    const accepted=await ports.run(db=>requestBillClosure(db,input.data))
    return accepted ? json({accepted:true},202)
      : json({error:'종결 요청이 불가능하거나 이미 처리한 신청입니다. 목록을 다시 확인해 주세요.'},409)
  } catch {
    return json({error:'종결 요청 결과를 확인하지 못했습니다. 목록을 갱신해 확인해 주세요.'},503)
  }
}

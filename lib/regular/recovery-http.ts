import { z } from 'zod'
import { readRegularBody, sameSite } from './admin-http'
import { configured, type discordWebPorts } from './discord-http'
import { requestDiscordReissue } from './discord-reissue'
import { RegularPolicyError } from './policy'

const headers = { 'Cache-Control':'private, no-store', 'X-Robots-Tag':'noindex, nofollow', 'Referrer-Policy':'no-referrer' }
const fail = (status:number,error:string) => Response.json({error},{status,headers})
const contact = z.strictObject({
  name:z.string(),studentPhone:z.string(),
})

// Anonymous requests only queue a notification. Never return a token, delivery
// status, name, or indication of whether the student/number is registered.
export async function requestReissueHttp(request:Request, ports:ReturnType<typeof discordWebPorts>) {
  if (!configured(ports)||!ports.recovery||!ports.reissue) return fail(404,'현재 링크 재발급을 이용할 수 없습니다.')
  if (request.method!=='POST') return fail(405,'지원하지 않는 요청입니다.')
  const site=request.headers.get('sec-fetch-site')
  if (!sameSite(request,ports.origin)||(site!==null&&site!=='same-origin')||new URL(request.url).search)
    return fail(403,'학원 연결 화면에서 다시 요청해 주세요.')
  try {
    const body=await readRegularBody(request,1024)
    if ('failure' in body) return body.failure
    const data=contact.safeParse(body.data)
    if (!data.success) return fail(400,'학생 이름과 본인 휴대폰 번호를 확인해 주세요.')
    await ports.run(db=>requestDiscordReissue(db,{sheetId:ports.sheetId},data.data))
    return Response.json({ok:true},{status:202,headers})
  } catch (e) {
    if (e instanceof RegularPolicyError) return fail(400,'학생 이름과 본인 휴대폰 번호를 확인해 주세요.')
    return fail(503,'지금은 재발급을 요청할 수 없습니다. 잠시 후 다시 시도해 주세요.')
  }
}

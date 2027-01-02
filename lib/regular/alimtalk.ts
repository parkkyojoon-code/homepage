import {createHmac,randomBytes} from 'node:crypto'
import {z} from 'zod'
import {safeNotionUrl} from './welcome-links'

// SOLAPI web-link buttons include the literal "https://" before each variable.
// No message may choose a different host or Notion page from the verified web app.
const preview='https://regular27-link-check-production.up.railway.app'
const origin=z.string().refine(value=>value==='https://pkjmath.com'||value===preview)
// SOLAPI 1048 counts the complete resolved button URL, including https://.
const buttonLimit=100
const notionUrl=z.string().transform(value=>safeNotionUrl(value)??'').pipe(z.string().min(1).max(buttonLimit))
const links=z.object({origin,notionUrl})
const withoutScheme=(url:string)=>url.slice('https://'.length)
const validHours='48'
const id=z.string().regex(/^[A-Za-z0-9_-]{1,120}$/)
const config=links.extend({
  apiKey:z.string().regex(/^[^\s,]+$/),apiSecret:z.string().regex(/^\S+$/),pfId:id,
  templates:z.strictObject({online:id,offline:id,reissue:id})
    .refine(values=>new Set(Object.values(values)).size===3),
})
const label=z.string().regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u).trim().min(1)
  .refine(value=>!/#\{|https?:\/\//i.test(value))
const common=z.object({
  origin,receiptId:z.uuidv4(),phone:z.string().regex(/^010\d{8}$/),
  courseName:label.max(100),token:z.string().regex(/^[A-Za-z0-9_-]{43}$/),
})
const message=z.discriminatedUnion('kind',[
  common.extend({kind:z.enum(['online','offline']),notionUrl,studentLabel:label.max(80),classLabel:label.max(250)}),
  common.extend({kind:z.literal('reissue')}),
])
const receipt=z.object({
  groupInfo:z.object({count:z.object({
    registeredSuccess:z.literal(1),registeredFailed:z.literal(0),sentFailed:z.literal(0).optional(),
  })}),
  failedMessageList:z.array(z.unknown()).max(0).optional(),
  messageList:z.tuple([z.object({
    messageId:id,statusCode:z.literal('2000'),customFields:z.object({pkjmathReceiptId:z.uuidv4()}),
  })]),
})

export interface AlimtalkProvider {
  send(input:z.input<typeof message>):Promise<{accepted:boolean;messageId?:string}>
}

// Use the same reviewed fields and masking for an explicitly requested replacement.
export function welcomeFields(name:string,mode:string,courseName:string,label:string,notionUrl:string) {
  const letters=Array.from(name.replace(/[^\p{L}]/gu,''))
  const studentLabel=letters.length<2?'*':letters[0]+'*'+(letters.length>2?letters.at(-1):'')
  const prefix=courseName+' · '
  return {kind:mode==='online'?'online' as const:'offline' as const,courseName,
    classLabel:label.startsWith(prefix)?label.slice(prefix.length):label,studentLabel,notionUrl}
}

export function checkAlimtalkLinks(settings:z.input<typeof links>) {
  if (!links.safeParse(settings).success) throw Error('ALIMTALK_CONFIGURATION_REQUIRED')
}

function variables(input:z.output<typeof message>) {
  const shared={
    '#{강의명}':input.courseName,'#{유효시간}':validHours,
    '#{연결주소}':withoutScheme(input.origin)+(input.origin===preview?'/d#':'/regular/discord#link=')+input.token,
  }
  if (input.kind==='reissue') return shared
  return {
    ...shared,'#{학생명}':input.studentLabel,'#{수강반}':input.classLabel,
    '#{안내주소}':withoutScheme(input.notionUrl),'#{수강주소}':'parkkyojoon.daechion.com',
  }
}

// SOLAPI's acceptance confirms queueing, not final delivery. Never fall back
// to an SMS or expose diagnostics that could contain the recipient or token.
export function solapiAlimtalkProvider(settings:z.input<typeof config> & {fetcher?:typeof fetch}):AlimtalkProvider {
  const checked=config.safeParse(settings)
  if (!checked.success) throw Error('ALIMTALK_CONFIGURATION_REQUIRED')
  const {apiKey,apiSecret,pfId,templates,origin}=checked.data
  const request=settings.fetcher??fetch
  return {async send(input) {
    try {
      const parsed=message.safeParse(input)
      if (!parsed.success || parsed.data.origin!==origin) return {accepted:false}
      if (parsed.data.kind!=='reissue' && parsed.data.notionUrl!==checked.data.notionUrl) return {accepted:false}
      const {receiptId,phone,kind}=parsed.data
      const fields=variables(parsed.data)
      if(Object.entries(fields).some(([key,value])=>key.endsWith('주소}') && ('https://'+value).length>buttonLimit))
        return {accepted:false}
      return await submitAlimtalk({apiKey,apiSecret,pfId,request},templates[kind],receiptId,phone,fields)
    } catch { return {accepted:false} }
  }}
}

export function solapiAuth({apiKey,apiSecret}:{apiKey:string;apiSecret:string}) {
  const date=new Date().toISOString(),salt=randomBytes(16).toString('hex')
  const signature=createHmac('sha256',apiSecret).update(date+salt).digest('hex')
  return `HMAC-SHA256 apiKey=${apiKey}, date=${date}, salt=${salt}, signature=${signature}`
}

export async function submitAlimtalk(
  settings:{apiKey:string;apiSecret:string;pfId:string;request:typeof fetch},
  templateId:string,receiptId:string,phone:string,fields:Record<string,string>,
) {
  const {request,pfId}=settings
  const response=await request('https://api.solapi.com/messages/v4/send-many/detail',{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
    headers:{'Content-Type':'application/json',
      Authorization:solapiAuth(settings)},
    body:JSON.stringify({
      messages:[{type:'ATA',to:phone,customFields:{pkjmathReceiptId:receiptId},
        kakaoOptions:{pfId,templateId,disableSms:true,variables:fields}}],
      showMessageList:true,allowDuplicates:false,strict:true,
    }),
  })
  if (!response.ok) return {accepted:false}
  const result=receipt.safeParse(await response.json())
  const row=result.success && result.data.messageList[0]
  if (!row || row.customFields.pkjmathReceiptId!==receiptId) return {accepted:false}
  return {accepted:true,messageId:row.messageId}
}

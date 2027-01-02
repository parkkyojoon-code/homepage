import { randomUUID } from 'node:crypto'
import { isAdminAuthed } from '@/lib/admin-auth'
import { saveClassImage } from '@/lib/classes'
import { sameSite } from '@/lib/regular/admin-http'
import { selectedProduct } from '@/lib/regular/operon-http'

export const runtime = 'nodejs'
const limit=5*1024*1024
const error=(message:string,status=400)=>Response.json({error:message},{status})

function extension(bytes:Buffer) {
  if (bytes.subarray(0,8).toString('hex')==='89504e470d0a1a0a') return 'png'
  if (bytes.subarray(0,3).toString('hex')==='ffd8ff') return 'jpg'
  if (/^GIF8[79]a$/.test(bytes.subarray(0,6).toString('ascii'))) return 'gif'
  if (bytes.subarray(0,4).toString()==='RIFF' && bytes.subarray(8,12).toString()==='WEBP') return 'webp'
}

export async function POST(request:Request) {
  if (process.env.REGULAR27_ADMIN_ENABLED!=='true' || !await isAdminAuthed())
    return error('관리자 로그인이 필요합니다.',401)
  if (!sameSite(request,process.env.REGULAR27_ORIGIN??'')) return error('요청 출처를 확인해 주세요.',403)
  const length=Number(request.headers.get('content-length'))
  if (!Number.isSafeInteger(length)||length<=0||length>limit+65536) return error('5MB 이하 이미지를 선택해 주세요.',413)
  try {
    const id=selectedProduct(request)
    const file=(await request.formData()).get('image')
    if (!(file instanceof File) || !file.size || file.size>limit) return error('5MB 이하 이미지를 선택해 주세요.')
    const buffer=Buffer.from(await file.arrayBuffer())
    const ext=extension(buffer)
    if (!ext) return error('JPG, PNG, WebP, GIF 이미지를 선택해 주세요.')
    const filename=id+'-'+randomUUID()+'.'+ext
    saveClassImage(filename,buffer)
    return Response.json({image:'/api/images/'+filename},{headers:{'Cache-Control':'private, no-store'}})
  } catch {return error('상품 번호와 이미지 파일을 확인해 주세요.')}
}

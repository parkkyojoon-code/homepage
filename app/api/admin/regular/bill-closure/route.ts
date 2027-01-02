import {isAdminAuthed} from '@/lib/admin-auth'
import {withAutomationClient} from '@/lib/daechion/database'
import {regularBillClosure} from '@/lib/regular/bill-closure-admin'

export const runtime='nodejs'
export const dynamic='force-dynamic'

export function POST(request:Request) {
  return regularBillClosure(request,{
    enabled:process.env.REGULAR27_ADMIN_ENABLED==='true',
    origin:process.env.REGULAR27_ORIGIN??'',
    authed:isAdminAuthed,
    run:withAutomationClient,
  })
}

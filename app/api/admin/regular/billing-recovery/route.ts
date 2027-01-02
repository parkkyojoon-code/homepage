import {isAdminAuthed} from '@/lib/admin-auth'
import {withAutomationClient} from '@/lib/daechion/database'
import {regularBillingRecovery} from '@/lib/regular/billing-recovery-admin'

export const runtime='nodejs'
export const dynamic='force-dynamic'
function handle(request:Request) {
  return regularBillingRecovery(request,{
    enabled:process.env.REGULAR27_ADMIN_ENABLED==='true',
    authed:isAdminAuthed,origin:process.env.REGULAR27_ORIGIN??'',run:withAutomationClient,
  })
}
export {handle as GET,handle as POST}

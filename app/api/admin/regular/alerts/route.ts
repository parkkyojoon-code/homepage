import { isAdminAuthed } from '@/lib/admin-auth'
import { withAutomationClient } from '@/lib/daechion/database'
import { regularAlertSettings } from '@/lib/regular/alert-settings'

export const runtime='nodejs'
export const dynamic='force-dynamic'

function handle(request:Request) {
  return regularAlertSettings(request,{
    enabled:process.env.REGULAR27_ADMIN_ENABLED==='true',
    origin:process.env.REGULAR27_ORIGIN??'',
    authed:isAdminAuthed,
    run:withAutomationClient,
  })
}

export { handle as GET, handle as PUT, handle as POST }

import { isAdminAuthed } from '@/lib/admin-auth'
import { withAutomationClient } from '@/lib/daechion/database'
import { deliveryBoard } from '@/lib/regular/delivery-admin'

export const runtime='nodejs'
export const dynamic='force-dynamic'

export function GET(){
  return deliveryBoard({
    enabled:process.env.REGULAR27_ADMIN_ENABLED==='true',
    authed:isAdminAuthed,
    run:withAutomationClient,
  })
}

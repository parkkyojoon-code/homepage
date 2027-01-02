import {isAdminAuthed} from '@/lib/admin-auth'
import {withAutomationClient} from '@/lib/daechion/database'
import {regularLmsSafeguards} from '@/lib/regular/lms-safeguards-admin'

export const runtime='nodejs'
export const dynamic='force-dynamic'

function handle(request:Request) {
  return regularLmsSafeguards(request,{
    enabled:process.env.REGULAR27_ADMIN_ENABLED==='true',
    authed:isAdminAuthed,
    origin:process.env.REGULAR27_ORIGIN??'',
    run:withAutomationClient,
  })
}
export {handle as GET,handle as POST}

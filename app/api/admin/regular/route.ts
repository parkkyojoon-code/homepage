import {isAdminAuthed} from '@/lib/admin-auth'
import {withAutomationClient} from '@/lib/daechion/database'
import {regularAdmin} from '@/lib/regular/admin-http'
import {configured,discordWebPorts} from '@/lib/regular/discord-http'

export const runtime='nodejs'
export const dynamic='force-dynamic'

// The dashboard needs availability only. Avoid loading the roster or opening a DB connection.
export async function HEAD() {
  const visible = process.env.REGULAR27_ADMIN_ENABLED==='true' && await isAdminAuthed()
  return new Response(null,{status:visible?204:404,headers:{'Cache-Control':'private, no-store'}})
}

function handle(request:Request) {
  const discord=discordWebPorts()
  return regularAdmin(request,{
    discordSheet:configured(discord) ? discord.sheetId : undefined,
    followup:discord.followup,
    recovery:discord.recovery,
    rosterSheet:discord.sheetId,
    enabled:process.env.REGULAR27_ADMIN_ENABLED==='true',
    allowHiddenStaff:process.env.REGULAR27_STAFF_HIDDEN_ENABLED==='true',
    origin:process.env.REGULAR27_ORIGIN??'',
    authed:isAdminAuthed,
    run:withAutomationClient,
  })
}

export {handle as GET, handle as POST, handle as PATCH}

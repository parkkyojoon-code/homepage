import { isAdminAuthed } from '@/lib/admin-auth'
import { regularDiscordAdmin } from '@/lib/regular/admin-http'
import { configured, discordWebPorts } from '@/lib/regular/discord-http'

export const runtime='nodejs'
export const dynamic='force-dynamic'

function handle(request:Request) {
  const discord=discordWebPorts()
  return regularDiscordAdmin(request,{
    enabled:process.env.REGULAR27_ADMIN_ENABLED==='true',
    recovery:discord.recovery,
    discordSheet:configured(discord) ? discord.sheetId : undefined,
    origin:discord.origin,authed:isAdminAuthed,run:discord.run,
  })
}
export {handle as POST,handle as PATCH}

import { discordCallback, discordWebPorts } from '@/lib/regular/discord-http'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export function GET(request:Request) {
  return discordCallback(request,discordWebPorts())
}

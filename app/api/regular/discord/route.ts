import { discordStudent, discordWebPorts } from '@/lib/regular/discord-http'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export function POST(request:Request) {
  return discordStudent(request,discordWebPorts())
}

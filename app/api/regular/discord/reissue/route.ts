import { discordWebPorts } from '@/lib/regular/discord-http'
import { requestReissueHttp } from '@/lib/regular/recovery-http'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export function POST(request: Request) {
  return requestReissueHttp(request, discordWebPorts())
}

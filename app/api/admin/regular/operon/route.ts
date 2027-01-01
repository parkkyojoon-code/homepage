import { operonAdmin } from '@/lib/regular/operon-http'
import { salePorts } from '@/lib/regular/server'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

function handle(request:Request) { return operonAdmin(request,salePorts()) }

export {handle as GET,handle as PUT,handle as PATCH,handle as POST}

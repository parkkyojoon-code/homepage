import { operonAdmin } from '@/lib/regular/operon-http'
import { salePorts } from '@/lib/regular/server'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export function GET(request:Request) { return operonAdmin(request,salePorts(),true) }

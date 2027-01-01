import { operonStudent } from '@/lib/regular/operon-http'
import { salePorts } from '@/lib/regular/server'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

function handle(request:Request) { return operonStudent(request,salePorts()) }

export {handle as GET,handle as POST}

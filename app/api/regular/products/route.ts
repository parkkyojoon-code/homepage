import { regularProducts } from '@/lib/regular/operon-http'
import { salePorts } from '@/lib/regular/server'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET() {
  return regularProducts(salePorts(), false)
}

import { NextResponse } from 'next/server'
import { loadClasses } from '@/lib/classes'
import { blockedLegacyCourse } from '@/lib/regular/legacy'
import {catalogFailure} from '@/lib/catalog-http'

export async function GET() {
  try{
  const classes = loadClasses()
  // 공개 API: visible=true인 것만
  return NextResponse.json(classes.filter(c => c.visible && !blockedLegacyCourse(c.id)).map(({discountPrices: _privateDiscounts,...product})=>product),
    {headers:{'Cache-Control':'no-store','X-Regular27-Public':String(process.env.REGULAR27_PUBLIC_ENABLED==='true')}})
  }catch(error){return catalogFailure(error)}
}

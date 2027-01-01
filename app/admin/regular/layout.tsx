import {notFound, redirect} from 'next/navigation'
import {isAdminAuthed} from '@/lib/admin-auth'

export const dynamic = 'force-dynamic'
export const metadata = { title: '정규반 최초 등록 | 수리논술', robots: { index: false, follow: false } }

export default async function RegularLayout({children}:{children:React.ReactNode}) {
  if(process.env.REGULAR27_ADMIN_ENABLED!=='true')notFound()
  if(!await isAdminAuthed())redirect('/admin')
  return children
}

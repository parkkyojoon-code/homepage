import { isRegularProductId } from '@/lib/regular/public'

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  if (!isRegularProductId((await params).id)) return {}
  return { title: '정규반 수업 신청 | 박교준 수리논술', robots: { index: false, follow: false } }
}

export default function ApplyLayout({ children }: { children: React.ReactNode }) {
  return children
}

import { Suspense } from 'react'
import OperonStudent from '@/components/regular/OperonStudent'

export const metadata = { title: '수리논술 오페론 | 박교준 수리논술', robots: { index: false, follow: false } }

export default function OperonCoursePage() {
  return <Suspense fallback={<p role="status">수업 정보를 불러오는 중입니다.</p>}>
    <OperonStudent stage="detail" />
  </Suspense>
}

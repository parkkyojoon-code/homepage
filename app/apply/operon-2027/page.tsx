import { Suspense } from 'react'
import OperonStudent from '@/components/regular/OperonStudent'

export const metadata = {
  title: '오페론 수업 신청 | 박교준 수리논술',
  robots: { index: false, follow: false },
}

export default function OperonApplicationPage() {
  return <Suspense fallback={<p role="status">신청 정보를 불러오는 중입니다.</p>}>
    <OperonStudent stage="apply" />
  </Suspense>
}

// The original public and admin URLs remain valid after adding other courses.
export const operonId = 'operon-2027'
export const extraProductPattern = 'p1-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'
export const regularProductPattern = '^(' + operonId + '|' + extraProductPattern + ')$'
const extraId = new RegExp('^' + extraProductPattern + '$')
export function isExtraProductId(value: unknown): value is string {
  return typeof value === 'string' && extraId.test(value)
}
export function isRegularProductId(value: unknown): value is string {
  return value === operonId || isExtraProductId(value)
}
export interface RegularDetails {
  name: string
  description: string
  duration: string
  keywords: string[]
  image: string
}
export interface RegularProductSummary extends Prices {
  productId: string
  details: RegularDetails
  published: boolean
  version: string
}
export const operon = {
  name: '수리논술 오페론',
  category: '수리논술',
  badge: 'BEST' as const,
  description: '최상위 대학 수리논술 합격을 목표로 하는 최강 프로그램입니다. 18년간의 노하우와 데이터를 바탕으로 설계된 커리큘럼으로 수리논술의 정점을 경험하세요.',
  duration: '주 1회 3시간 정규 수업 | 온라인 VOD · 오프라인 선택',
  keywords: ['적중률 100%', '논술 첨삭', '합격률 90%'],
  image: '/images/suri.jpg',
}

interface Prices {
  onlineTuition: number
  offlineTuition: number
  textbookFee: number
}

export interface PublicOffer extends Prices {
  productId?: string
  details?: RegularDetails
  version: string
  sections: { classId: string; mode: 'online' | 'offline'; label: string }[]
  accepting: boolean
  preview: boolean
}

export interface PublicQuote {
  snapshot: string
  classLabel: string
  mode: 'online' | 'offline'
  tuition: number
  textbookFee: number
  total: number
}

export interface OperonSettings extends Prices {
  details?: RegularDetails
  lectureId: string
  lessonId: string
  offlineLectureIds: string[]
  classes: { classId: string; campus: string; schedule: string }[]
}

export interface OperonLecture {
  id: string
  name: string
  opened: boolean
  lessons: { id: string; name: string }[]
}

export interface OperonRoomCheck {
  label: string
  remaining: number | null
}

export interface OperonBoard {
  version: string | null
  settings: OperonSettings | null
  published: boolean
  publicEnabled: boolean
  intakeEnabled: boolean
}

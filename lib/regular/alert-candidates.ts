import type { LedgerClient } from '../daechion/ledger'

const labels = {
  paid: '수납 확인',
  billing: '청구서 발송',
  payment: '결제 확인',
  lms: '대치온 등록',
  tag: '대치온 태그 부여',
  welcome: '최초 안내 알림톡',
  discord: '디스코드 연결',
  reissue: '디스코드 링크 재발급',
  cards: '학생카드 대조',
  cardSync: '학생카드 전체 조회',
  roster: '구글 시트 명단 반영',
}

type Stage = keyof typeof labels
type Kind = 'registration' | 'error'

export type AlertCandidate = {
  registrationId: string
  eventKey: string
  kind: Kind
  stage: Stage
  stageLabel: string
  studentKey: string
  studentName: string
  studentPhone: string
  guardianPhone: string
  campus: string
  reason: string
}

export type AlertWindow = { registrationSince: Date | null; errorSince: Date | null }

// Do not forward a provider response, an exception or a user-entered note.
const reasons: Record<Stage, Record<string,string>> = {
  paid: { paid: '홈페이지 결제 확인 완료' },
  billing: { quote: '신청 정보 또는 금액 불일치', send_unknown: '발송 결과 미확인',
    preflight_legacy:'기존 주문의 계정 생성 기록 대조 필요',preflight_quote:'청구 전 신청 내용 대조 필요',
    preflight_identity:'청구 전 대치온 학생 이름·연락처 대조 필요',preflight_lookup:'청구 전 대치온 학생 조회 실패',
    stale:'청구 전 24시간 경과 또는 신청 정보 변경으로 재확인 필요',
    preflight_course:'청구 전 강의 개설 상태 확인 필요',preflight_lesson:'청구 전 차시 구성 확인 필요',
    preflight_tenant:'청구 전 대치온 사업장 대조 필요',preflight_catalog:'청구 전 대치온 조회 실패' },
  payment: {
    account: '결제선생 사업장 설정 확인 필요', reference: '청구번호 불일치',
    quote: '신청 정보 또는 금액 불일치', cancelled: '결제 취소 확인 필요',
    destroyed: '청구서 파기 확인 필요', amount: '승인 금액 불일치', time: '승인 시각 확인 필요',
    read_failed: '결제선생 조회 3회 이상 실패',
  },
  lms: {
    stale:'직접 등록 건의 수납과 수강 의사 재확인 필요',
    tenant: '대치온 사업장 설정 확인 필요', identity: '학생 이름 또는 연락처 대조 필요',
    binding: '기존 대치온 계정 대조 필요', lookup: '학생 조회 실패',
    create_unknown: '계정 생성 결과 미확인', payment: '수납 기록 대조 필요',
    payment_read: '결제 승인 상태 재조회 실패', catalog: '강의 목록 조회 실패',
    course: '연결 강의 확인 필요', lesson: '차시 구성 확인 필요', auth: '대치온 관리자 인증 확인 필요',
    enroll: '수강 등록 결과 미확인', access: '강의 접근 권한 미확인', unconfirmed: '권한 처리 결과 미확인',
    busy: '동일 학생 또는 관리자 연결 사용 중', missing: '등록 작업 누락',
  },
  tag: { review: '계정의 수강 태그 확인 필요' },
  welcome: { failed:'첫 안내 전송 실패', timeout:'첫 안내 최종 결과 확인 지연', unconfirmed: '최초 안내 발송 결과 미확인' },
  discord: {
    invite_pending:'초대 요청 후 15분 넘게 발급되지 않음',
    identity: '디스코드 계정 대조 필요', role: '학생 역할 부여 확인 필요', invite: '서버 초대 확인 필요',
    room: '개인관리방 또는 접근 권한 확인 필요', auth: '서버 봇 인증 확인 필요',
    settings: '반 역할 또는 카테고리 설정 확인 필요', network: '디스코드 응답 미확인',
  },
  reissue: { failed:'재발급 안내 전송 실패', timeout:'재발급 안내 최종 결과 확인 지연', unconfirmed: '재발급 안내 발송 결과 미확인' },
  cards: {
    identity: '카드의 학생 정보 대조 필요', duplicate: '일치하는 카드가 여러 건임',
    class: '카드의 수업 지역과 반 대조 필요', invalid: '응답 형식 또는 제출 시각 확인 필요',
  },
  cardSync: { stale: '학생카드 조회가 15분 이상 중단됨' },
  roster: { review: '명단의 중복·수정 내역 또는 연동 상태 확인 필요' },
}

// Exclude reservations before limiting so earlier jobs cannot starve later ones.
export async function alertCandidates(db: LedgerClient, options: AlertWindow, nextUnsent=false): Promise<AlertCandidate[]> {
  if (!options.registrationSince && !options.errorSince) return []
  const key=nextUnsent
    ? "a.event_key || coalesce(':' || (extract(epoch from a.incident_at)*1000000)::bigint::text,'')"
    : 'a.event_key'
  const { rows } = await db.query<{
    registration_id: string; event_key: string; kind: Kind; stage: Stage; problem:string
    student_key: string; student_name: string; student_phone: string; guardian_phone: string; campus: string
  }>(`SELECT registration_id,${key} AS event_key,kind,stage,problem,
      student_key,student_name,student_phone,guardian_phone,campus
    FROM regular27.alert_candidates a
    WHERE ((kind='registration' AND event_at >= $1::timestamptz)
       OR (kind='error' AND event_at >= $2::timestamptz))
    ${nextUnsent ? `AND NOT EXISTS (SELECT 1 FROM regular27.alert_deliveries d
      WHERE d.registration_id=a.registration_id AND d.kind=a.kind AND d.event_key=${key})` : ''}
    ORDER BY event_at,registration_id,event_key ${nextUnsent ? 'LIMIT 1' : ''}`,
    [options.registrationSince?.toISOString() ?? null, options.errorSince?.toISOString() ?? null])
  return rows.map(row=>({
    registrationId:row.registration_id, eventKey:row.event_key, kind:row.kind,
    stage:row.stage, stageLabel:labels[row.stage],
    studentKey:row.student_key, studentName:row.student_name, studentPhone:row.student_phone,
    guardianPhone:row.guardian_phone, campus:row.campus,
    reason:row.problem==='delayed' ? '자동 처리 지연' : reasons[row.stage][row.problem] ?? '담당자 확인 필요',
  }))
}

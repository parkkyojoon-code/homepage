import type { LedgerClient } from '../daechion/ledger'
import { sectionSchema } from './policy'

// A product label, classId or schedule can contain another campus name. Only
// use the mode and campus pinned to this confirmation, never a substring.
export function regularStudentTag(raw:unknown) {
  const parsed=sectionSchema.safeParse(raw)
  if (!parsed.success || !parsed.data.enabled) return null
  if (parsed.data.mode==='online') return '수리논술 온라인'
  const {campus}=parsed.data
  return ['일산','대치','송도','부산'].includes(campus) ? '수리논술 '+campus : null
}

// Match the lesson picker in workers/daechion/browser/provider.cjs before
// allowing publication or writing an enrollment through the full-course API.
export function canSelectLessons(lessons:readonly {name:string}[],firstOnly:boolean) {
  const names=lessons.map(lesson=>lesson.name.replace(/\s+/gu,' ').trim())
  if (!names.length || names.some(name=>!name || name==='전체 선택')) return false
  return firstOnly ? names.filter(name=>name===names[0]).length===1 :
    names.length<=20 && new Set(names).size===names.length
}

export const lmsIssues = {
  tenant: '대치온 사업장 연결을 확인해 주세요.',
  identity: '학생 이름과 학생·보호자 번호가 동일한 계정에 해당하는지 확인해 주세요.',
  binding: '기존에 연결한 학생과 현재 대치온 계정을 대조해 주세요.',
  lookup: '학생 조회를 완료하지 못했습니다.',
  create_unknown: '계정 생성 결과가 불확실합니다. 대치온에서 학생을 먼저 조회해 주세요.',
  payment: '청구번호와 승인 금액·시각 또는 현장 확인 기록을 대조해 주세요.',
  payment_read: '결제선생에서 현재 승인 상태를 확인하지 못했습니다.',
  catalog: '강의 목록을 조회하지 못했습니다.',
  course: '신청 당시 연결한 강의와 현재 개설 상태를 확인해 주세요.',
  lesson: '신청 당시 첫 차시 또는 현재 차시 구성이 일치하지 않습니다.',
  auth: '대치온 관리자 연결을 확인해 주세요.',
  enroll: '수강 등록 결과가 불확실합니다. 대치온에서 등록된 차시를 확인해 주세요.',
  access: '차시 영상·자료와 공통 자료실 권한을 확인해 주세요.',
  unconfirmed: '권한 작업이 중단됐습니다. 이미 부여된 권한을 확인해 주세요.',
  busy: '같은 번호 또는 관리자 연결을 사용 중입니다.',
}

export function pinnedTargets(raw:unknown) {
  const section = sectionSchema.parse(raw)
  const ids = section.mode === 'online' ? [section.lectureId] : section.lectureIds
  if (!section.enabled || !section.tenantId || !ids?.length || new Set(ids).size !== ids.length)
    throw Error('REGULAR_LMS_MAPPING')
  return {tenantId:section.tenantId, targets:ids.map(id => ({
    lectureId:Number(id), firstLessonId:section.mode === 'online' ? Number(section.lessonId) : null,
  }))}
}

// Called only in the transaction accepting a new confirmation. Network calls
// belong to the separate worker, never the payment or on-site transaction.
export async function enqueueLms(db:LedgerClient, registrationId:string, section:unknown, manualAccess=false) {
  if(manualAccess){
    // Persist an account-only job with no grant rows. Even an older worker
    // that sees this job will stop at the missing grants before any enrollment.
    const {tenantId}=pinnedTargets(section)
    await db.query('INSERT INTO regular27.lms_jobs(registration_id,tenant_id,manual_access) VALUES($1,$2,true)',
      [registrationId,tenantId])
    return
  }
  let mapping
  try {mapping = pinnedTargets(section)} catch {
    // Don't lose a real receipt if an old, incomplete course setting was used.
    await db.query(`INSERT INTO regular27.lms_jobs(registration_id,tenant_id,state,issue)
      VALUES($1,'','review','course')`,[registrationId])
    return
  }
  await db.query('INSERT INTO regular27.lms_jobs(registration_id,tenant_id) VALUES($1,$2)',
    [registrationId,mapping.tenantId])
  for (const target of mapping.targets)
    await db.query(`INSERT INTO regular27.lms_grants(registration_id,lecture_id,first_lesson_id)
      VALUES($1,$2,$3)`,[registrationId,target.lectureId,target.firstLessonId])
}

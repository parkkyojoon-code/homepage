import { readFields, type Fields } from './registration-form'

type ClassChoice = { classId: string; label: string }
export type QuickChoices = {
  onlineClass?: ClassChoice | null
  extraOnline?: ClassChoice[]
  classes: (ClassChoice & { campus: string; schedule: string; productName?:string })[]
}
export type Campus = { name: string; online: boolean; courses: ClassChoice[] }

// The opaque class ID is bound to the verified offer revision. Never derive
// it from a campus label, silently choose between schedules or trim a label.
export function campusOptions(choices: QuickChoices) {
  const result: Campus[] = []
  const online=[...(choices.onlineClass?[choices.onlineClass]:[]),...(choices.extraOnline??[])]
  if (online.length) result.push({ name: online.length===1 ? online[0].label : '온라인', online: true, courses: online })
  for (const item of choices.classes) {
    if (!item.campus || !item.schedule || !item.classId ||
        item.label !== (item.productName?item.productName+' · ':'')+item.campus+' · '+item.schedule) continue
    const campus = result.find(c => !c.online && c.name === item.campus)
    if (campus) campus.courses.push(item)
    else result.push({ name: item.campus, online: false, courses: [item] })
  }
  return result
}

export function quickRequest(draft: Fields, campus: Campus | undefined, selected: string, manualAccess: boolean) {
  if (!campus) return '수강 캠퍼스를 선택해 주세요.'
  const course = campus.courses.length === 1 ? campus.courses[0] : campus.courses.find(c => c.classId === selected)
  if (!course) return '수강할 반과 시간을 선택해 주세요.'
  const result = readFields({ ...draft, checkedBy: '관리자' }, false)
  if (typeof result === 'string') return result
  return {
    course: course.label, online: campus.online,
    payload: {
      student: result.student, noticePhone: result.noticePhone, checkedBy: result.checkedBy,
      classId: course.classId, evidence: { kind: 'external' as const, reference: '외부 수납 확인' },
      ...(manualAccess && { manualAccess: true as const }),
    },
  }
}

export function accessScope(online: boolean, manual: boolean) {
  if (manual) return '대치온 계정만 확인하거나 생성합니다. 차시와 공통 자료실 권한은 그대로 두며 담당자가 직접 설정합니다.'
  return online ? '온라인은 첫 차시와 공통 자료실만 개방합니다.' :
    '현강은 지정한 정규 강의의 전체 차시와 공통 자료실을 개방합니다.'
}

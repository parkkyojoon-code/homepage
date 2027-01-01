import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DaechionError, type DaechionStudent, type StudentInput, type StudentPort } from '../lib/daechion/client'
import { RegularIdentityError, resolveRegularStudent } from '../lib/regular/lms-identity'

const input = { name: '검수 학생', studentPhone: '01000001111', guardianPhone: '01000002222' }
const profile: DaechionStudent = {
  id: 51, active: false, name: ' 검수   학생 '.normalize('NFD'), studentPhoneNumber: '010 0000 1111',
  parentPhoneNumber: '010-0000-3333', parentPhoneNumber2: '010-0000-2222',
}
const fails = (code: RegularIdentityError['code']) => (error: unknown) =>
  error instanceof RegularIdentityError && error.code === code && error.message === code

function fixture(overrides: Partial<StudentPort> = {}) {
  let fences = 0, creates = 0
  const queries: [string, string][] = [], details: number[] = []
  const port: StudentPort = {
    async students(phone, name) {
      queries.push([phone, name])
      return overrides.students ? overrides.students(phone, name) : [profile]
    },
    async student(id) {
      details.push(id)
      return overrides.student ? overrides.student(id) : profile
    },
    async createStudent(values) {
      creates++
      return overrides.createStudent ? overrides.createStudent(values) : profile
    },
  }
  const options = { creationAttempted: false, beforeCreate: async () => { fences++ } }
  return { port, options, queries, details, writes: () => [fences, creates] }
}

test('정규반 대치온 · 비활성 계정과 두 보호자 슬롯을 확인하고 청구 번호는 제외한다', async () => {
  for (const guardianPhone of [undefined, '01000003333', input.guardianPhone]) {
    const f = fixture()
    const raw = { ...input, guardianPhone, payerPhone: '01000004444' }
    const resolved = await resolveRegularStudent(f.port, raw, { ...f.options, knownId: profile.id })
    assert.deepEqual(resolved, { student: profile, created: false })
    assert.deepEqual(f.queries, [[input.studentPhone, ''], ...(guardianPhone ? [[guardianPhone, '']] : [])])
    assert.deepEqual(f.details, [profile.id])
    assert.deepEqual(f.writes(), [0, 0])
  }
})

test('정규반 대치온 · 동명이인, 가족 번호 공유, 역할 역전, 상세 정보 변경은 자동 연결하지 않는다', async () => {
  const swapped = { ...profile, studentPhoneNumber: input.guardianPhone, parentPhoneNumber2: input.studentPhone }
  for (const overrides of [
    { students: async () => [swapped] },
    { students: async () => [{ ...profile, studentPhoneNumber: '01000005555' }] },
    { students: async () => [{ ...profile, name: '다른 학생' }] },
    { students: async () => [{ ...profile, parentPhoneNumber2: null }] },
    { students: async (phone: string) => phone === input.guardianPhone ? [] : [profile] },
    { students: async (phone: string) => phone === input.guardianPhone ? [profile, { ...profile, id: 52 }] : [profile] },
    { student: async () => ({ ...profile, parentPhoneNumber2: null }) },
    { student: async () => ({ ...profile, studentPhoneNumber: '01000005555' }) },
  ]) {
    const f = fixture(overrides)
    await assert.rejects(resolveRegularStudent(f.port, input, f.options), fails('identity'))
    assert.deepEqual(f.writes(), [0, 0])
  }
})

test('정규반 대치온 · 잘못된 입력과 동일한 학생·보호자 번호는 조회 전에 거절한다', async () => {
  const f = fixture()
  for (const patch of [{ name: ' ' }, { studentPhone: '123' }, { guardianPhone: '010-0000-1111' }])
    await assert.rejects(resolveRegularStudent(f.port, { ...input, ...patch }, f.options), fails('identity'))
  assert.deepEqual(f.queries, [])
  assert.deepEqual(f.writes(), [0, 0])
})

test('정규반 대치온 · 고정한 학생 ID가 없어졌거나 달라졌을 때 새 계정을 만들지 않는다', async () => {
  for (const overrides of [
    { students: async () => [] },
    { students: async () => [{ ...profile, id: 52 }] },
    { student: async () => ({ ...profile, id: 52 }) },
    { student: async () => { throw new DaechionError('student_result_mismatch') } },
  ]) {
    const f = fixture(overrides)
    await assert.rejects(resolveRegularStudent(f.port, input, { ...f.options, knownId: profile.id }), fails('binding'))
    assert.deepEqual(f.writes(), [0, 0])
  }
})

test('정규반 대치온 · 계정 생성 전에 번호를 선점하고 다시 조회한 뒤 정규화한 정보만 보낸다', async () => {
  const events: string[] = [], writes: StudentInput[] = []
  const f = fixture({
    students: async phone => { events.push(phone); return [] },
    createStudent: async values => { events.push('create'); writes.push(values); return profile },
  })
  const raw = { ...input, name: ' 검수   학생 ', studentPhone: '010-0000-1111', payerPhone: '01000004444' }
  const result = await resolveRegularStudent(f.port, raw, {
    creationAttempted: false, beforeCreate: async () => { events.push('fence') },
  })
  assert.deepEqual(result, { student: profile, created: true })
  const phones = [input.studentPhone, input.guardianPhone]
  assert.deepEqual(events, [...phones, 'fence', ...phones, 'create'])
  assert.deepEqual(writes, [input])
  assert.deepEqual(f.details, [profile.id])
})

test('정규반 대치온 · 선점 직후 다른 경로에서 등록된 학생을 발견하면 기존 계정을 사용한다', async () => {
  let visible = false
  const f = fixture({ students: async () => visible ? [profile] : [] })
  const result = await resolveRegularStudent(f.port, input, {
    creationAttempted: false, beforeCreate: async () => { visible = true },
  })
  assert.deepEqual(result, { student: profile, created: false })
  assert.deepEqual(f.writes(), [0, 0])
})

test('정규반 대치온 · 조회 실패와 선점 실패 시 민감 정보를 노출하거나 생성을 강행하지 않는다', async () => {
  const fail = async (): Promise<never> => { throw Error(input.studentPhone) }
  for (const overrides of [{ students: fail }, { student: fail }]) {
    const f = fixture(overrides)
    await assert.rejects(resolveRegularStudent(f.port, input, f.options), fails('lookup'))
    assert.deepEqual(f.writes(), [0, 0])
  }
  const f = fixture({ students: async () => [] })
  await assert.rejects(resolveRegularStudent(f.port, input, { ...f.options, beforeCreate: fail }), fails('binding'))
  assert.deepEqual(f.writes(), [0, 0])
})

test('정규반 대치온 · 생성 응답이 유실되면 다시 만들지 않고 같은 학생의 조회 결과로만 복구한다', async () => {
  let visible = false
  const f = fixture({
    students: async () => visible ? [profile] : [],
    createStudent: async () => { throw Error(input.studentPhone) },
  })
  await assert.rejects(resolveRegularStudent(f.port, input, f.options), fails('create_unknown'))
  const retry = { ...f.options, creationAttempted: true }
  await assert.rejects(resolveRegularStudent(f.port, input, retry), fails('create_unknown'))
  visible = true
  assert.deepEqual(await resolveRegularStudent(f.port, input, retry), { student: profile, created: false })
  assert.deepEqual(f.writes(), [1, 1])
})

test('정규반 대치온 · 생성 중 충돌하거나 생성 결과가 다르면 반환된 학생 번호만 믿지 않는다', async () => {
  for (const createStudent of [
    async () => { throw new DaechionError('student_exists', 409, profile.id) },
    async () => ({ ...profile, name: '다른 학생' }),
  ]) {
    const f = fixture({ students: async () => [], createStudent })
    await assert.rejects(resolveRegularStudent(f.port, input, f.options), fails('identity'))
    assert.deepEqual(f.writes(), [1, 1])
  }
})

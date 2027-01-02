import { DaechionError, normalizePhone, type DaechionStudent, type StudentInput, type StudentPort } from '../daechion/client'
import { parseStudent } from './policy'

export class RegularIdentityError extends Error {
  constructor(readonly code: 'identity' | 'lookup' | 'create_unknown' | 'binding') {
    super(code)
    this.name = 'RegularIdentityError'
  }
}

interface IdentityOptions {
  knownId?: number
  creationAttempted: boolean
  beforeCreate(): Promise<void>
}

const validId = (id: number) => Number.isSafeInteger(id) && id > 0

// Whitelist the two login numbers. The billing contact may be an unrelated payer.
function loginInput(raw: StudentInput): StudentInput {
  try {
    const { name, studentPhone, guardianPhone } = parseStudent({
      name: raw.name, studentPhone: raw.studentPhone, guardianPhone: raw.guardianPhone,
    })
    if (guardianPhone !== studentPhone)
      return { name, studentPhone, ...(guardianPhone ? { guardianPhone } : {}) }
  } catch { /* Do not include contact information in a worker error. */ }
  throw new RegularIdentityError('identity')
}

function verify(profile: DaechionStudent, input: StudentInput) {
  try {
    const guardians = [profile.parentPhoneNumber, profile.parentPhoneNumber2]
      .filter((v): v is string => !!v?.trim()).map(normalizePhone)
    // A guardian's login is not proof of the learner's identity. Unlike the
    // previous course flow, matching a profile with swapped roles is unsafe.
    if (validId(profile.id) && profile.name.trim().normalize('NFC').replace(/\s+/gu, ' ') === input.name &&
        normalizePhone(profile.studentPhoneNumber ?? '') === input.studentPhone &&
        !guardians.includes(input.studentPhone) &&
        (!input.guardianPhone || guardians.includes(input.guardianPhone))) return
  } catch { /* A malformed profile cannot establish a match. */ }
  throw new RegularIdentityError('identity')
}

async function read<T>(lookup: () => Promise<T>): Promise<T> {
  try { return await lookup() } catch (error) {
    if (error instanceof DaechionError && error.code === 'student_result_mismatch')
      throw new RegularIdentityError('binding')
    throw new RegularIdentityError('lookup')
  }
}

type StudentLookup = Pick<StudentPort, 'students' | 'student'>

async function refresh(port: StudentLookup, id: number, input: StudentInput) {
  const profile = await read(() => port.student(id))
  if (profile?.id !== id) throw new RegularIdentityError('binding')
  verify(profile, input)
  return profile
}

async function find(port: StudentLookup, input: StudentInput, knownId?: number) {
  const phones = input.guardianPhone ? [input.studentPhone, input.guardianPhone] : [input.studentPhone]
  let id: number | undefined
  let missing = false
  for (const phone of phones) {
    // Do not filter by name. A second student using a shared number must be visible.
    const matches = await read(() => port.students(phone, ''))
    if (!Array.isArray(matches)) throw new RegularIdentityError('lookup')
    if (!matches.length) missing = true
    for (const profile of matches) {
      verify(profile, input)
      if (id !== undefined && profile.id !== id) throw new RegularIdentityError('identity')
      id = profile.id
    }
  }
  if (knownId !== undefined && id !== knownId) throw new RegularIdentityError('binding')
  if (id === undefined) return null
  if (missing) throw new RegularIdentityError('identity')
  return refresh(port, id, input)
}

// Both a verified existing login and no matching login are eligible. Never
// reserve a creation or call the write API while checking an unpaid request.
export async function checkRegularLogin(port:StudentLookup, raw:StudentInput) {
  await find(port,loginInput(raw))
}

export async function resolveRegularStudent(port: StudentPort, raw: StudentInput, options: IdentityOptions):
  Promise<{student: DaechionStudent; created: boolean}> {
  const input = loginInput(raw)
  const { knownId, creationAttempted } = options
  if (knownId !== undefined && !validId(knownId)) throw new RegularIdentityError('binding')
  const existing = await find(port, input, knownId)
  if (existing) return { student: existing, created: false }
  if (creationAttempted !== false) throw new RegularIdentityError('create_unknown')

  // Persist the one-shot permission before writing. A parallel registration
  // may have appeared between the first search and the phone claims.
  try { await options.beforeCreate() } catch { throw new RegularIdentityError('binding') }
  const concurrent = await find(port, input)
  if (concurrent) return { student: concurrent, created: false }
  let created: DaechionStudent
  try { created = await port.createStudent(input) } catch (error) {
    if (error instanceof DaechionError && error.status === 409 && error.code === 'student_exists')
      throw new RegularIdentityError('identity')
    throw new RegularIdentityError('create_unknown')
  }
  verify(created, input)
  return { student: await refresh(port, created.id, input), created: true }
}

import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'
import { daechionClient } from '../.regular-build/lib/daechion/client.js'
import { operonAdmin, operonStudent } from '../.regular-build/lib/regular/operon-http.js'
import { makeOperon, readOperon, saveOperon } from '../.regular-build/lib/regular/operon.js'
import { adminBoard, confirmOnsite } from '../.regular-build/lib/regular/ledger.js'
import { editRegistration } from '../.regular-build/lib/regular/admin-edits.js'
import { sendNextBill, pollNextPayment } from '../.regular-build/lib/regular/billing.js'
import { runNextLms } from '../.regular-build/lib/regular/lms.js'
import { regularAdmin } from '../.regular-build/lib/regular/admin-http.js'
import { syncCards } from '../.regular-build/lib/regular/cards.js'
import { discordStudent } from '../.regular-build/lib/regular/discord-http.js'
import { requestDiscordReissue, runNextReissue } from '../.regular-build/lib/regular/discord-reissue.js'
import {
  beginDiscord, checkDiscord, confirmDiscord, consumeDiscordState, finishDiscord, openDiscord, readDiscord,
} from '../.regular-build/lib/regular/discord-store.js'
import { runNextDiscord } from '../.regular-build/lib/regular/discord-worker.js'
import { studentFollowup } from '../.regular-build/lib/regular/followup.js'
import { runNextWelcome } from '../.regular-build/lib/regular/welcome.js'

const origin = 'https://operon.example.test'
const tenantId = 'qa-academy'
const student = { name: '정규 검수', studentPhone: '01000001111', guardianPhone: '01000002222' }
const payerPhone = '01000003333'
const first = 'R27-008'
const batch = { from: '2001-01-01T00:00:00Z' }
const settings = {
  onlineTuition: 400000, offlineTuition: 800000, textbookFee: 39000,
  lectureId: '101', lessonId: '211', offlineLectureIds: ['101', '102'],
  classes: [{ classId: 'sat', campus: '검수관', schedule: '토요일 오전' }],
}
const catalog = { tenantId, lectures: [
  { id: '101', name: '정규반', opened: true, lessons: [{ id: '211', name: '1~4주' }, { id: '212', name: '5~8주' }] },
  { id: '102', name: '정규반', opened: true, lessons: [{ id: '221', name: '보충 1' }, { id: '222', name: '보충 2' }] },
  { id: '103', name: '별도 특강', opened: true, lessons: [{ id: '231', name: '별도 특강' }] },
] }
const profile = { id: 5301, name: student.name, active: true,
  studentPhoneNumber: student.studentPhone, parentPhoneNumber: null, parentPhoneNumber2: student.guardianPhone }

// No network, browser session or credentials. The doubles report every external
// write, including writes for which the final access check could not be verified.
function providers() {
  const effects = { sent: [], reads: [], phones: [], created: [], enrolled: [], first: [], all: [] }
  const profiles = []
  const lectures = catalog.lectures.map(l => ({ id: Number(l.id), name: l.name, opened: l.opened,
    weeklyLectures: l.lessons.map(w => ({ ...w, id: Number(w.id) })) }))
  const approval = { state: 'W' }
  const payment = {
    accountId: 'fixture-billing',
    async send(job) {
      effects.sent.push(job)
      return 'SENT'
    },
    async read(billId) {
      effects.reads.push(billId)
      return { ...approval }
    },
  }
  const api = {
    me: async () => ({ tenantId, scopes: ['students:read', 'students:write', 'lectures:read', 'enrollments:write'] }),
    lectures: async () => structuredClone(lectures),
    async students(phone) {
      effects.phones.push(phone)
      return profiles.filter(p => [p.studentPhoneNumber, p.parentPhoneNumber, p.parentPhoneNumber2].includes(phone))
    },
    student: async id => profiles.find(p => p.id === id),
    async createStudent(input) {
      effects.created.push(input)
      const user = { id: profile.id, name: input.name, active: true,
        studentPhoneNumber: input.studentPhone, parentPhoneNumber: input.guardianPhone, parentPhoneNumber2: null }
      profiles.push(user)
      return user
    },
    async enroll(lectureId, studentId) {
      effects.enrolled.push({ lectureId, studentId })
      const ids = lectures.find(l => l.id === lectureId).weeklyLectures.map(w => w.id)
      return { lectureId, studentId, enrolledWeeklyLectureIds: ids.slice(0, 1), alreadyEnrolledWeeklyLectureIds: ids.slice(1) }
    },
  }
  const access = {
    isAvailable: () => true,
    refreshSession: async () => ({ refreshed: true }),
    async ensureFirstLessonAccess(job) {
      await job.beforeWrite()
      const { lectureId, studentId, weeklyLectureId, studentPhone } = job
      effects.first.push({ lectureId, studentId, weeklyLectureId, studentPhone })
      await job.beforeWrite()
      if (!job.enrollmentRecorded) await job.recordEnrollment()
      return { verified: true, lectureId, studentId, weeklyLectureIds: [weeklyLectureId] }
    },
    async ensureContentAccess(job) {
      await job.beforeWrite()
      const { lectureId, studentId, weeklyLectureIds } = job
      effects.all.push({ lectureId, studentId, weeklyLectureIds })
      await job.beforeWrite()
      return { verified: true, lectureId, studentId, weeklyLectureIds }
    },
  }
  return { ports: { tenantId, api, access, payment }, effects, approval, profiles, lectures }
}

describe('오페론 최초 수강 확정과 대치온 연결', () => {
  const db = new PGlite()
  let offer, fixture
  before(async () => {
    for (const file of ['001_initial.sql', '002_billing.sql', '003_lms.sql',
      '004_discord.sql', '005_welcome.sql', '006_recovery.sql', '007_admin_edits.sql','008_manual_lms.sql','009_external_paid.sql',
      '010_products.sql','011_operational_alerts.sql','012_access_checks.sql'])
      await db.exec(readFileSync(new URL('../db/regular/' + file, import.meta.url), 'utf8'))
  })
  after(async () => db.close())
  beforeEach(async () => {
    await db.exec('TRUNCATE regular27.students CASCADE')
    fixture = providers()
    offer = makeOperon(settings, catalog, true)
    await db.query('UPDATE regular27.intake SET offer=$1, roster_imported_at=now(), next_number=8', [JSON.stringify(offer)])
  })
  const run = (scope = batch) => runNextLms(db, fixture.ports, scope)
  const retryDue = () => db.query("UPDATE regular27.lms_jobs SET next_try=now() WHERE state='pending'")
  const registration = async () => (await adminBoard(db)).registrations[0]
  const noGrants = () => {
    const { created, enrolled, first, all } = fixture.effects
    assert.deepEqual([created, enrolled, first, all], [[], [], [], []])
  }
  async function post(input, code) {
    const request = new Request(origin + '/api/regular/operon', {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
      body: JSON.stringify(input),
    })
    const response = await operonStudent(request, { origin, publicEnabled: true, intakeEnabled: true, run: fn => fn(db) })
    assert.equal(response.status, code)
    return response.json()
  }
  async function web(classId = 'online', paid = true, noticePhone) {
    const sale = { student, payerPhone, noticePhone, version: offer.revision, classId }
    const { quote } = await post({ ...sale, action: 'quote' }, 200)
    await post({ ...sale, action: 'register', snapshot: quote.snapshot, agreed: true }, 201)
    const { rows: [record] } = await db.query('SELECT id, student_key FROM regular27.registrations')
    const scope = { studentKey: record.student_key, registrationId: record.id }
    const { payment } = fixture.ports
    assert.equal(await sendNextBill(db, payment, scope), 'sent')
    assert.equal(fixture.effects.sent[0].recipientPhone, payerPhone)
    if (paid) Object.assign(fixture.approval, { state: 'F', billId: fixture.effects.sent[0].billId,
      amountWon: quote.total, paidAt: new Date().toISOString() })
    else Object.assign(fixture.approval, { billId: fixture.effects.sent[0].billId, amountWon: null, paidAt: null })
    await db.query('UPDATE regular27.bills SET next_check=now()')
    assert.equal(await pollNextPayment(db, payment, scope), paid ? 'paid' : 'waiting')
    return scope
  }
  async function onsite() {
    const { classes } = await adminBoard(db)
    const { registration } = await confirmOnsite(db, randomUUID(), { student, classId: classes[0].classId,
      evidence: { kind: 'roster', reference: '검수 명단 1행' }, checkedBy: '검수 담당자' })
    assert.equal(registration.paid, false)
    return { studentKey: registration.studentKey, registrationId: registration.id }
  }
  async function directOnline(evidence, noticePhone, manualAccess) {
    const { onlineClass } = await adminBoard(db)
    const request = new Request(origin + '/api/admin/regular', {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
      body: JSON.stringify({ student, classId: onlineClass.classId, evidence, noticePhone, manualAccess, checkedBy: '검수 담당자' }),
    })
    const response = await regularAdmin(request, { enabled: true, origin, authed: async () => true, run: fn => fn(db) })
    assert.equal(response.status, 201)
    const { registration: row } = await response.json()
    assert.equal(row.source, 'onsite')
    assert.equal(row.paid, evidence.kind !== 'roster')
    const scope = { studentKey: row.studentKey, registrationId: row.id }
    assert.equal(await sendNextBill(db, fixture.ports.payment, scope), 'empty')
    assert.equal(await pollNextPayment(db, fixture.ports.payment, scope), 'empty')
    return scope
  }

  it('다른 강의의 잘못된 차시 목록은 해당 ID만 격리한다',async()=>{
    const scope=await web()
    const [target]=fixture.lectures
    const rows=[target,{id:999,name:'종강',opened:false,weeklyLectures:null}]
    const client=daechionClient({apiKey:'fixture',fetcher:async()=>Response.json(rows)})
    await assert.rejects(client.lectures(),{code:'invalid_response'})
    fixture.ports.api.lectures=client.lectures
    assert.equal(await run(scope),'done')
    assert.deepEqual(fixture.effects.first.map(x=>x.lectureId),[101])
  })

  for(const [reason,rows] of [
    ['대상 차시 목록 오류',target=>[{...target,weeklyLectures:null}]],
    ['잘못된 행에 같은 대상 ID',target=>[target,{...target,weeklyLectures:null}]],
    ['대상 ID 중복',target=>[target,target]],
  ]) it(reason+' 시 자동 등록을 막는다',async()=>{
    const scope=await web()
    fixture.ports.api.lectures=daechionClient({apiKey:'fixture',
      fetcher:async()=>Response.json(rows(fixture.lectures[0]))}).lectures
    assert.equal(await run(scope),'review')
    await db.query('UPDATE regular27.lms_jobs SET attempts=6,next_try=now()')
    assert.equal(await run(),'empty')
    noGrants()
  })

  it('인증 장애로 5회 이상 조회만 실패하면 재점검 간격을 늘리고 복구 후 학생과 결제를 다시 확인한다',async()=>{
    const scope=await web()
    const {api}=fixture.ports, original=api.me
    api.me=async()=>{throw Error('offline')}
    for (const [idx,minutes] of [1,1,1,1,5,10,20,40,40].entries()){
      assert.equal(await run(),idx<4?'pending':'review')
      noGrants()
      const {rows:[job]}=await db.query(`SELECT round(extract(epoch FROM next_try-now())/60)::int AS delay,
        issue,creation_attempted FROM regular27.lms_jobs`)
      assert.deepEqual(job,{delay:minutes,issue:'auth',creation_attempted:false})
      assert.equal(await run(scope),'empty')
      await db.query('UPDATE regular27.lms_jobs SET next_try=now()')
    }
    api.me=original
    assert.equal(await run({from:'2099-01-01T00:00:00Z'}),'empty')
    assert.equal(await run(),'done')
    assert.equal(await run(scope),'empty')
    assert.equal(fixture.effects.created.length,1)
    assert.equal(fixture.effects.first.length,1)
    assert.equal(fixture.effects.sent.length,1)
    assert.ok(fixture.effects.reads.length>10)
  })

  for(const [reason,block] of [
    ['계정 생성 시도 기록',()=>db.exec('UPDATE regular27.lms_jobs SET creation_attempted=true')],
    ['학생 연결 기록',()=>db.exec('UPDATE regular27.lms_jobs SET student_id=5301,linked_at=now()')],
    ['권한 쓰기 기록',()=>db.exec("UPDATE regular27.lms_grants SET state='writing',lesson_ids='[211]'::jsonb")],
    ['계정 대조 문제',()=>db.exec("UPDATE regular27.lms_jobs SET issue='identity'")],
  ]) it(reason+'이 있으면 이전 조회 실패를 자동 복구하지 않는다',async()=>{
    const scope=await web()
    await db.exec("UPDATE regular27.lms_jobs SET state='review',attempts=5,issue='auth',next_try=now()")
    await block()
    assert.equal(await run(scope),'empty')
    noGrants()
  })

  it('기존 조회 보류 중 결제가 취소된 경우 수강을 열지 않는다',async()=>{
    const scope=await web()
    await db.exec("UPDATE regular27.lms_jobs SET state='review',attempts=5,issue='catalog',next_try=now()")
    fixture.approval.state='C'
    assert.equal(await run(scope),'review')
    assert.equal((await db.query('SELECT issue FROM regular27.lms_jobs')).rows[0].issue,'payment')
    noGrants()
  })

  for (const [mode,checks] of [['online',[false]],['online',[true]],['sat',[true,false]],['sat',[true,true]]]) {
    it(mode+' 권한 설정과 첫 영상 확인을 분리한다 '+checks.join(','),async()=>{
      const scope=await web(mode)
      const access=fixture.ports.access, method=mode==='online'?'ensureFirstLessonAccess':'ensureContentAccess'
      const prior=access[method],observations=[...checks]
      access[method]=async job=>{
        assert.equal(job.verifyFirstVideo,true)
        return {...await prior(job),firstVideoVerified:observations.shift()}
      }
      assert.equal(await run(scope),'done')
      assert.deepEqual((await db.query('SELECT first_video_verified FROM regular27.lms_grants ORDER BY lecture_id'))
        .rows.map(r=>r.first_video_verified),checks)
      assert.equal((await registration()).lms.firstVideoVerified,checks.every(Boolean))
      await db.exec('UPDATE regular27.lms_grants SET first_video_verified=NULL')
      assert.equal((await registration()).lms.firstVideoVerified,undefined)
      assert.equal(await run(),'empty')
    })
  }

  it('간편 등록 수업 조회는 인증 후 캠퍼스와 반만 반환하고 학생·결제 정보는 반환하지 않는다', async () => {
    await onsite()
    const get = (view, authed = true) => regularAdmin(new Request(origin + '/api/admin/regular?' + view),
      { enabled: true, origin, authed: async () => authed, run: fn => fn(db) })
    assert.equal((await get('view=classes', false)).status, 401)
    assert.equal((await get('view=classes&id=' + randomUUID())).status, 400)
    assert.equal((await get('view=other')).status, 400)
    const response = await get('view=classes')
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.deepEqual(Object.keys(body).sort(), ['classes', 'onlineClass'])
    const { classes, onlineClass } = await adminBoard(db)
    assert.deepEqual(body, { classes, onlineClass })
    assert.equal(body.classes[0].campus, '검수관')
    assert.equal(body.classes[0].schedule, '토요일 오전')
    assert.ok(!JSON.stringify(body).includes(student.name))
  })

  it('학생 신청과 잘못된 형식에는 관리자용 수동 설정을 적용할 수 없다', async () => {
    await post({ action: 'quote', classId: 'online', version: offer.revision, student, manualAccess: true }, 400)
    const { onlineClass } = await adminBoard(db)
    await assert.rejects(confirmOnsite(db, randomUUID(), { student, classId: onlineClass.classId,
      checkedBy: '검수', evidence: { kind: 'roster', reference: '검수' }, manualAccess: 'false' }),
    { code: 'INVALID_ONSITE' })
    assert.deepEqual((await adminBoard(db)).registrations, [])
    noGrants()
  })

  for (const allowHiddenStaff of [false, true]) {
    it('공개 검증을 거쳐 숨긴 수업은 명시적으로 허용했을 때만 관리자 등록 가능 · ' + allowHiddenStaff, async () => {
      const api = { enabled: true, origin, authed: async () => true, run: fn => fn(db) }
      const request = (path, method, payload) => new Request(origin + path, { method,
        headers: { Origin: origin, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
        body: JSON.stringify(payload) })
      const browse = async flag => (await regularAdmin(new Request(origin + '/api/admin/regular?view=classes'),
        { ...api, allowHiddenStaff: flag })).json()
      const add = async (flag, choice) => regularAdmin(request('/api/admin/regular', 'POST', {
        student, classId: choice.classId, evidence: { kind: 'external', reference: '확인' }, checkedBy: '담당자',
      }), { ...api, allowHiddenStaff: flag })
      const prior = await browse(true)
      const result = await operonAdmin(request('/api/admin/regular/operon', 'PATCH', { version: offer.revision }),
        { ...api, allowHiddenStaff, publicEnabled: true, intakeEnabled: true })
      assert.equal(result.status, 200)
      const hidden = (await readOperon(db)).current.offer
      assert.equal(hidden.webPublished, false)
      assert.equal(hidden.hiddenFromRevision, allowHiddenStaff ? offer.revision : undefined)
      const publicResult = await operonStudent(new Request(origin + '/api/regular/operon'),
        { ...api, publicEnabled: true, intakeEnabled: true, allowHiddenStaff })
      assert.equal(publicResult.status, 404)
      assert.deepEqual(await browse(false), { classes: [] })
      assert.equal((await add(true, prior.onlineClass)).status, 409)
      const choices = await browse(true)
      if (allowHiddenStaff) {
        assert.equal(choices.classes.length, 1)
        assert.ok(choices.onlineClass)
        assert.equal((await add(false, choices.onlineClass)).status, 409)
        assert.equal((await add(true, choices.onlineClass)).status, 201)
        assert.equal(await run(), 'done')
        assert.deepEqual(fixture.effects.first.map(g => g.weeklyLectureId), [211])
      } else {
        assert.deepEqual(choices, { classes: [] })
        assert.equal(await run(), 'empty')
      }
      const fresh = makeOperon(settings, catalog, false)
      await assert.rejects(saveOperon(db, hidden.revision, { ...fresh, hiddenFromRevision: offer.revision }, false))
      await saveOperon(db, hidden.revision, fresh, false)
      assert.deepEqual(await browse(true), { classes: [] })
      assert.equal((await add(true, choices.onlineClass ?? prior.onlineClass)).status, 409)
      assert.deepEqual(fixture.effects.sent, [])
    })
  }

  it('수동 설정 현강생은 기존 계정만 연결하고 재접수·수납 수정 뒤에도 강의와 자료실을 변경하지 않는다', async () => {
    const { classes } = await adminBoard(db)
    const key = randomUUID()
    const input = { student, classId: classes[0].classId, manualAccess: true, noticePhone: student.studentPhone,
      evidence: { kind: 'external', reference: '현장 수납 확인' }, checkedBy: '검수 담당자' }
    const { registration: first } = await confirmOnsite(db, key, input)
    assert.equal(first.paid, true)
    assert.equal(first.lms.manualAccess, true)
    assert.equal(first.lms.total, 0)
    assert.equal((await confirmOnsite(db, key, input)).duplicate, true)
    await assert.rejects(confirmOnsite(db, key, { ...input, manualAccess: false }), { code: 'REPLAY_CONFLICT' })
    fixture.profiles.push(profile)
    fixture.ports.api.lectures = assert.fail
    fixture.ports.access.refreshSession = assert.fail
    assert.equal(await run(), 'manual')
    await editRegistration(db, randomUUID(), {
      id: first.id, version: 0, student, noticePhone: student.studentPhone, checkedBy: '검수 담당자',
      reason: '외부 수납 금액 확인', acknowledged: true,
      evidence: { kind: 'receipt', reference: '외부 거래', amount: 800000, paidOn: '2026-01-01' },
    })
    assert.equal(await run(), 'empty')
    assert.deepEqual((await registration()).lms, { status: 'manual', manualAccess: true, issue: null,
      completed: 0, total: 0, studentId: String(profile.id) })
    assert.equal((await db.query('SELECT * FROM regular27.lms_grants')).rows.length, 0)
    await assert.rejects(db.query("UPDATE regular27.lms_jobs SET state='done'"))
    noGrants()
  })

  for (const conflict of ['tenant', 'identity', 'grant']) {
    it('수동 권한 학생도 학원·계정·작업의 충돌이 있으면 계정 생성을 중지한다 · ' + conflict, async () => {
      const scope = await directOnline({ kind: 'external', reference: '별도 수납' }, student.studentPhone, true)
      if (conflict === 'tenant') fixture.ports.api.me = async () => ({ tenantId: 'different' })
      if (conflict === 'identity') fixture.profiles.push({ ...profile, name: '다른 학생' })
      if (conflict === 'grant') await db.query(
        'INSERT INTO regular27.lms_grants(registration_id,lecture_id,first_lesson_id) VALUES($1,101,211)', [scope.registrationId])
      assert.equal(await run(), 'review')
      assert.equal((await registration()).lms.manualAccess, true)
      assert.equal(await run(), 'empty')
      noGrants()
    })
  }

  it('수동 학생 생성 직후 응답이 끊기면 재시도에서 기존 계정을 찾아 연결하고 권한은 바꾸지 않는다', async () => {
    const scope = await directOnline({ kind: 'external', reference: '별도 수납' }, student.studentPhone, true)
    const create = fixture.ports.api.createStudent
    fixture.ports.api.createStudent = async input => { await create(input); throw Error('lost') }
    assert.equal(await run(scope), 'pending')
    await retryDue()
    assert.equal(await run(scope), 'manual')
    assert.equal(await run(scope), 'empty')
    const { created, first, enrolled, all } = fixture.effects
    assert.deepEqual(created, [student])
    assert.deepEqual([first, enrolled, all], [[], [], []])
  })

  it('온라인 신규 등록은 고정된 첫 차시만 열고, 다른 청구 번호로 학생을 찾거나 다시 등록하지 않는다', async () => {
    const scope = await web()
    const { effects } = fixture
    assert.equal((await registration()).lms.status, 'pending')
    assert.equal(await run({ ...scope, registrationId: randomUUID() }), 'empty')
    noGrants()
    assert.equal(await run(scope), 'done')
    assert.equal(await run(), 'empty')
    assert.deepEqual(effects.created, [student])
    assert.ok(!effects.phones.includes(payerPhone))
    assert.deepEqual(effects.enrolled, [])
    assert.deepEqual(effects.all, [])
    assert.deepEqual(effects.first, [{ lectureId: 101, studentId: profile.id, weeklyLectureId: 211, studentPhone: student.studentPhone }])
    assert.ok(effects.reads.length > 1 && effects.reads.every(id => id === fixture.approval.billId))
    assert.deepEqual((await registration()).lms, { status: 'done', issue: null, completed: 1, total: 1, studentId: String(profile.id) })
  })

  it('온라인 직접 등록에서 첫 차시 등록 후 공통 자료실 확인이 실패하면 완료나 재청구로 이어지지 않는다', async () => {
    const scope = await directOnline({ kind: 'roster', reference: '온라인 검수 명단 2행' }, student.guardianPhone)
    const { ports, effects } = fixture
    const firstAccess = ports.access.ensureFirstLessonAccess
    ports.access.ensureFirstLessonAccess = async job => {
      await firstAccess(job)
      throw Error('VERIFY_LIBRARY')
    }
    assert.equal(await run(scope), 'review')
    assert.equal(await run(), 'empty')
    assert.equal((await registration()).lms.completed, 0)
    assert.deepEqual(effects.first.map(g => g.weeklyLectureId), [211])
    assert.deepEqual([effects.enrolled, effects.all, effects.sent, effects.reads], [[], [], [], []])
  })

  for (const [scenario, mismatch] of [
    ['승인 내역 일치', null],
    ['승인 금액 변경', 'amount'],
    ['수정 이력과 학생 정보 불일치', 'identity'],
  ]) {
    it('결제 후 관리자 연락처 정정 시 원래 견적을 유지하고 수납과 수정 이력을 다시 확인한다 · ' + scenario, async () => {
      const scope = await web('online', true, student.guardianPhone)
      const { effects, approval } = fixture
      const quote = async () => (await db.query(
        'SELECT web_quote FROM regular27.registrations WHERE id=$1', [scope.registrationId])).rows[0].web_quote
      const original = await quote()
      const corrected = { name: '정정 검수', studentPhone: '01000005555', guardianPhone: '01000006666' }
      const edit = await editRegistration(db, randomUUID(), {
        id: scope.registrationId, version: 0, student: corrected, noticePhone: corrected.guardianPhone,
        checkedBy: '검수 담당자', reason: '학생과 보호자 연락처 재확인', acknowledged: true,
      })
      assert.deepEqual(edit, { ok: true, duplicate: false })
      assert.deepEqual(original.student, student)
      assert.equal(original.total, 439000)
      const reads = effects.reads.length
      if (mismatch === 'amount') approval.amountWon -= 1
      if (mismatch === 'identity')
        await db.query("UPDATE regular27.students SET student_phone='01000007777' WHERE student_key=$1", [scope.studentKey])
      assert.equal(await run(scope), mismatch ? 'review' : 'done')
      assert.equal(await run(scope), 'empty')
      assert.deepEqual(await quote(), original)
      assert.equal(effects.sent.length, 1)
      if (mismatch !== 'identity') {
        assert.ok(effects.reads.length > reads)
        assert.ok(effects.reads.every(id => id === approval.billId))
      }
      if (mismatch) return noGrants()
      assert.deepEqual(effects.created, [corrected])
      assert.deepEqual(effects.first, [{ lectureId: 101, studentId: profile.id, weeklyLectureId: 211, studentPhone: corrected.studentPhone }])
      assert.ok(!effects.phones.includes(student.studentPhone))
      assert.deepEqual([effects.enrolled, effects.all], [[], []])
    })
  }

  for (const viaWeb of [true, false]) {
    it((viaWeb ? '홈페이지 현강 결제' : '현장 명단 확정') + ' 후 지정한 정규 강의의 전 차시만 열고 같은 학생의 기존 계정을 사용한다', async () => {
      fixture.profiles.push(profile)
      const scope = viaWeb ? await web('sat') : await onsite()
      const { effects } = fixture
      assert.equal(scope.studentKey, first)
      assert.equal(await run(), 'done')
      assert.equal(await run(scope), 'empty')
      assert.deepEqual(effects.created, [])
      assert.deepEqual(effects.first, [])
      assert.deepEqual(effects.enrolled, [{ lectureId: 101, studentId: profile.id }, { lectureId: 102, studentId: profile.id }])
      assert.deepEqual(effects.all, [
        { lectureId: 101, studentId: profile.id, weeklyLectureIds: [211, 212] },
        { lectureId: 102, studentId: profile.id, weeklyLectureIds: [221, 222] },
      ])
      if (!viaWeb) assert.deepEqual([effects.sent, effects.reads], [[], []])
      const row = await registration()
      assert.equal(row.paid, viaWeb)
      assert.deepEqual(row.lms, { status: 'done', issue: null, completed: 2, total: 2, studentId: String(profile.id) })
    })
  }

  it('청구서가 발송되어도 미납이면 학생 생성과 강의 등록을 시작하지 않는다', async () => {
    const scope = await web('online', false)
    assert.equal(await run(scope), 'empty')
    assert.equal(await run(), 'empty')
    noGrants()
  })

  it('결제 후 첫 차시가 바뀌면 다른 차시로 대체하지 않는다', async () => {
    const scope = await web()
    fixture.profiles.push(profile)
    fixture.lectures[0].weeklyLectures.reverse()
    assert.equal(await run(scope), 'review')
    noGrants()
    assert.equal((await registration()).lms.status, 'review')
  })

  for (const classId of ['online', 'sat']) {
    it((classId === 'online' ? '온라인' : '현강') + ' 수납 확정 후 상품의 연결 강의가 바뀌어도 기존 신청에 고정된 강의만 연다', async () => {
      const scope = await web(classId)
      const replacement = makeOperon({ ...settings, lectureId: '103', lessonId: '231', offlineLectureIds: ['103'] }, catalog, true)
      await db.query('UPDATE regular27.intake SET offer=$1', [JSON.stringify(replacement)])
      assert.equal(await run(scope), 'done')
      const { first, all, enrolled } = fixture.effects
      assert.deepEqual(first.map(g => [g.lectureId, g.weeklyLectureId]), classId === 'online' ? [[101, 211]] : [])
      const original = classId === 'online' ? [] : [101, 102]
      assert.deepEqual(enrolled.map(g => g.lectureId), original)
      assert.deepEqual(all.map(g => g.lectureId), original)
    })
  }

  for (const persisted of [true, false]) {
    it('계정 생성 응답 유실 후 ' + (persisted ? '학생 조회로 복구하고 한 번만 등록한다' : '계정이 보이지 않아도 생성을 반복하지 않는다'), async () => {
      const scope = await web()
      const { ports, effects, profiles } = fixture
      const create = ports.api.createStudent
      ports.api.createStudent = async input => {
        await create(input)
        if (!persisted) profiles.length = 0
        throw Error('response lost after submit')
      }
      assert.equal(await run(scope), 'pending')
      assert.equal(effects.first.length, 0)
      const lookups = effects.phones.length
      await retryDue()
      assert.equal(await run(scope), persisted ? 'done' : 'review')
      assert.equal(await run(), 'empty')
      assert.ok(effects.phones.length > lookups)
      assert.deepEqual(effects.created, [student])
      assert.equal(effects.first.length, persisted ? 1 : 0)
      assert.equal((await registration()).lms.studentId, persisted ? String(profile.id) : null)
    })
  }

  for (const expire of [false, true]) {
    it('같은 신청 처리 중 다른 작업자가 ' + (expire ? '만료된 작업을 인계해도 쓰기 중이던 권한은 재등록하지 않는다' : '실행되어도 한 번만 등록한다'), async () => {
      const scope = await web()
      const { access } = fixture.ports
      const firstAccess = access.ensureFirstLessonAccess
      const attempts = []
      let concurrent
      access.ensureFirstLessonAccess = job => firstAccess({ ...job, beforeWrite: async () => {
        await job.beforeWrite()
        if (attempts.length) return
        // Pause at the first possible external write and run another full
        // worker invocation before the original receives an acknowledgement.
        attempts.push((await db.query('SELECT state FROM regular27.lms_grants')).rows[0].state)
        if (expire) await db.query("UPDATE regular27.lms_jobs SET lease_until=now()-interval '1 second'")
        concurrent = await run(scope)
      } })
      assert.equal(await run(scope), expire ? 'stale' : 'done')
      assert.deepEqual(attempts, ['writing'])
      assert.equal(concurrent, expire ? 'review' : 'empty')
      assert.equal(await run(), 'empty')
      assert.equal(fixture.effects.first.length, 1)
      assert.equal(fixture.effects.created.length, 1)
      assert.equal((await registration()).lms.status, expire ? 'review' : 'done')
    })
  }

  for (const transportError of [true, false]) {
    it('결제선생 ' + (transportError ? '통신 실패' : '승인 상태 불명') + ' 시 쓰기를 보류하고 같은 청구 번호로 재조회한 뒤 진행한다', async () => {
      const scope = await web()
      const { payment } = fixture.ports
      const read = payment.read
      payment.read = async billId => {
        fixture.effects.reads.push(billId)
        if (transportError) throw Error('temporary outage')
        return { state: 'UNKNOWN' }
      }
      assert.equal(await run(scope), 'pending')
      assert.equal(await run(), 'empty')
      noGrants()
      payment.read = read
      await retryDue()
      assert.equal(await run(), 'done')
      const { sent, reads, created, first } = fixture.effects
      assert.equal(sent.length, 1)
      assert.ok(reads.length >= 3 && reads.every(id => id === sent[0].billId))
      assert.deepEqual(created, [student])
      assert.equal(first.length, 1)
    })
  }

  it('프로세스2가 학생 또는 보호자 번호를 처리 중이면 대기하며 청구서 수신 번호는 신원 대조에서 제외한다', async t => {
    const scope = await web()
    // This database holds only the two fields needed to model an existing claim.
    await db.exec('CREATE SCHEMA daechion_orders; CREATE TABLE daechion_orders.phone_claims(phone text PRIMARY KEY, order_id uuid)')
    t.after(() => db.exec('DROP SCHEMA daechion_orders CASCADE'))
    for (const phone of [student.studentPhone, student.guardianPhone, payerPhone]) {
      await db.query('INSERT INTO daechion_orders.phone_claims VALUES($1,$2)', [phone, randomUUID()])
    }
    for (const phone of [student.studentPhone, student.guardianPhone]) {
      assert.equal(await run(scope), 'pending')
      noGrants()
      await db.query('DELETE FROM daechion_orders.phone_claims WHERE phone=$1', [phone])
      await retryDue()
    }
    assert.equal(await run(scope), 'done')
    assert.deepEqual(fixture.effects.created, [student])
    assert.equal(fixture.effects.first.length, 1)
    assert.deepEqual((await db.query('SELECT phone FROM daechion_orders.phone_claims')).rows, [{ phone: payerPhone }])
  })

  for (const [name, patch] of [
    ['동명이인의 보호자 번호만 일치하면', { studentPhoneNumber: '01000009999' }],
    ['학생 번호가 같고 이름이 다르면', { name: '다른 학생' }],
    ['학생과 보호자 전화번호가 서로 바뀌면', { studentPhoneNumber: student.guardianPhone, parentPhoneNumber2: student.studentPhone }],
  ]) {
    it(name + ' 계정 생성과 권한 부여를 보류한다', async () => {
      await web()
      fixture.profiles.push({ ...profile, ...patch })
      assert.equal(await run(), 'review')
      noGrants()
      const { lms } = await registration()
      assert.equal(lms.status, 'review')
      assert.ok(lms.issue)
    })
  }

  for (const [name, patch] of [
    ['결제 취소', { state: 'C' }],
    ['승인 금액 변경', { amountWon: 438999 }],
    ['승인 시각 변경', { paidAt: '2001-01-01T00:00:00.000Z' }],
    ['청구 번호 변경', { billId: '01111111111111111111' }],
  ]) {
    it('결제 확정 이후 ' + name + ' 시 저장된 수납만 믿고 권한을 부여하지 않는다', async () => {
      await web()
      Object.assign(fixture.approval, patch)
      assert.equal(await run(), 'review')
      noGrants()
      assert.equal((await registration()).lms.status, 'review')
    })
  }

  it('온라인 등록 응답 후 권한 검증에 실패해도 성공 처리하거나 재등록하지 않는다', async () => {
    await web()
    const access = fixture.ports.access
    const firstAccess = access.ensureFirstLessonAccess
    access.ensureFirstLessonAccess = async job => ({ ...await firstAccess(job), verified: false })
    assert.equal(await run(), 'review')
    assert.equal(await run(), 'empty')
    assert.equal(fixture.effects.first.length, 1)
    const row = await registration()
    assert.equal(row.lms.status, 'review')
    assert.equal(row.lms.completed, 0)
  })

  it('온라인 권한을 적용하기 직전에 결제가 취소되면 첫 쓰기 전에 멈춘다', async () => {
    await web()
    fixture.profiles.push(profile)
    const access = fixture.ports.access
    const firstAccess = access.ensureFirstLessonAccess
    let opened = false
    access.ensureFirstLessonAccess = async job => {
      opened = true
      fixture.approval.state = 'C'
      return firstAccess(job)
    }
    assert.equal(await run(), 'review')
    assert.ok(opened)
    noGrants()
  })

  it('현강 등록 응답에 다른 차시가 섞이면 해당 강의의 자료를 열거나 등록을 반복하지 않는다', async () => {
    await onsite()
    const api = fixture.ports.api
    const enroll = api.enroll
    api.enroll = async (...args) => {
      const result = await enroll(...args)
      return { ...result, alreadyEnrolledWeeklyLectureIds: [231] }
    }
    assert.equal(await run(), 'review')
    assert.equal(await run(), 'empty')
    assert.equal(fixture.effects.enrolled.length, 1)
    assert.deepEqual(fixture.effects.all, [])
    assert.equal((await registration()).lms.completed, 0)
  })

  it('계정 생성 직전 결제 조회만 실패하면 다음 시도에서 한 번만 생성한다', async () => {
    await web()
    const payment = fixture.ports.payment
    const read = payment.read
    let calls = 0
    payment.read = async id => ++calls === 2 ? {state:'UNKNOWN'} : read(id)
    assert.equal(await run(), 'pending')
    noGrants()
    await retryDue()
    assert.equal(await run(), 'done')
    assert.equal(fixture.effects.created.length, 1)
  })

  it('현강 등록 후 관리자 연결이 사용 중이면 권한만 이어서 처리한다', async () => {
    await onsite()
    const access = fixture.ports.access
    const grant = access.ensureContentAccess
    access.ensureContentAccess = async () => { throw Error('CONTENT_SESSION_BUSY') }
    assert.equal(await run(), 'pending')
    assert.equal(fixture.effects.enrolled.length, 1)
    assert.equal(fixture.effects.all.length, 0)
    access.ensureContentAccess = grant
    fixture.lectures[0].weeklyLectures.reverse()
    await retryDue()
    assert.equal(await run(), 'done')
    assert.deepEqual(fixture.effects.enrolled.map(e => e.lectureId), [101,102])
    assert.deepEqual(fixture.effects.all.map(e => e.lectureId), [101,102])
  })

  for (const change of ['보호자 변경', '차시 추가']) {
    it('첫 강의 처리 후 '+change+' 시 다음 강의를 등록하기 전에 멈춘다', async () => {
      await onsite()
      const access = fixture.ports.access
      const grant = access.ensureContentAccess
      access.ensureContentAccess = async job => {
        const result = await grant(job)
        if (change === '보호자 변경') fixture.profiles[0].parentPhoneNumber = '01000009999'
        else fixture.lectures[1].weeklyLectures.push({id:223,name:'보충 3'})
        return result
      }
      assert.equal(await run(), 'review')
      assert.equal(fixture.effects.enrolled.length, 1)
      assert.equal((await registration()).lms.completed, 1)
    })
  }

  it('현강 두 번째 강의의 일부 차시만 확인된 경우 전체 완료로 간주하지 않는다', async () => {
    await onsite()
    const access = fixture.ports.access
    const fullAccess = access.ensureContentAccess
    access.ensureContentAccess = async job => {
      const result = await fullAccess(job)
      return job.lectureId === 102 ? { ...result, weeklyLectureIds: [221] } : result
    }
    assert.equal(await run(), 'review')
    assert.equal(await run(), 'empty')
    assert.equal(fixture.effects.enrolled.length, 2)
    const row = await registration()
    assert.equal(row.lms.status, 'review')
    assert.equal(row.lms.completed, 1)
    assert.equal(row.lms.total, 2)
  })

  describe('같은 등록 건의 수납·대치온·알림톡·디스코드·학생카드 통합 검수', () => {
    const sheetId = 'fixture-roster'
    const ports = { enabled: true, origin, sheetId, followup: true, run: fn => fn(db),
      clientId: '100000000000000001', clientSecret: 'fixture', cardUrl: 'https://forms.gle/Testing12345',
      notionUrl: 'https://example.notion.site/guide-0123456789abcdef0123456789abcdef' }
    const id = n => '1000000000000000' + String(n).padStart(2, '0')
    const user = { id: id(10), username: 'fixture_student' }
    const config = { guildId: id(1), botId: id(2), entryChannelId: id(3), categoryId: id(4),
      coachRoleId: id(5), ascenderRoleId: id(6), protectedUserIds: [id(7)], classes: {
        online: { roleId: id(8), label: '온라인' }, sat: { roleId: id(9), label: '검수관 · 토요일 오전' },
      } }
    before(async () => {
      await db.query('UPDATE regular27.intake SET roster_file=$1', [sheetId])
    })

    for (const [path, classId, viaWeb, phone, retry, evidence, manual] of [
      ['홈페이지 온라인 결제', 'online', true, student.guardianPhone, false],
      ['홈페이지 현강 결제와 첫 안내 실패 시 학생 요청에 따른 재발급', 'sat', true, '01000004444', true],
      ['현장 명단 확정', 'sat', false, student.studentPhone, false],
      ['명단으로 온라인 직접 등록', 'online', false, '01000004444', false,
        { kind: 'roster', reference: '온라인 검수 명단 1행' }],
      ['별도 수납으로 온라인 직접 등록', 'online', false, student.guardianPhone, false,
        { kind: 'receipt', reference: '온라인 수납 검수', amount: 439000, paidOn: new Date().toISOString().slice(0, 10) }],
      ['외부 수납 학생의 대치온 계정만 생성', 'online', false, student.guardianPhone, false,
        { kind: 'external', reference: '외부 수납 확인' }, true],
    ]) {
      it(path + ' 후 학생카드를 늦게 제출해도 한 번만 등록하고 같은 학생의 상태를 갱신한다', async () => {
        const online = classId === 'online'
        const mode = online ? 'online' : 'offline'
        const section = config.classes[classId]
        const scope = viaWeb ? await web(classId, true, phone) : evidence ? await directOnline(evidence, phone, manual) : await onsite()
        const { effects } = fixture
        const messages = []
        const provider = { async send(message) {
          messages.push(message)
          if (retry && message.kind !== 'reissue') throw Error('unconfirmed delivery')
          return { accepted: true, messageId: randomUUID() }
        } }
        const welcome = () => runNextWelcome(db, provider, ports, batch,
          (url, init) => discordStudent(new Request(url, init), ports))
        const card = submitted => syncCards(db, sheetId, async students => {
          assert.deepEqual(students, [{ ...student, studentKey: scope.studentKey, classId, classLabel: section.label, mode }])
          return new Map([[scope.studentKey, { status: submitted ? 'submitted' : 'missing',
            shipping: online ? (submitted ? 'provided' : 'pending') : 'pickup', reason: null }]])
        })
        const delivery = retry ? 'review' : 'accepted'
        assert.equal(await welcome(), delivery)
        assert.equal(await welcome(), 'empty')
        assert.equal(messages[0].classLabel, section.label)
        assert.equal(await run(), manual ? 'manual' : 'done')
        assert.equal(await card(false), 'checked')
        if (retry) {
          await requestDiscordReissue(db, ports, { name: student.name, studentPhone: student.studentPhone })
          assert.equal(await runNextReissue(db, provider, ports), 'accepted')
          assert.equal(await runNextReissue(db, provider, ports), 'empty')
        }
        const { session } = await openDiscord(db, messages.at(-1).token)
        const status = async () => studentFollowup(db, session, await readDiscord(db, session), ports)
        assert.equal((await status()).cardUrl, ports.cardUrl)
        const state = await beginDiscord(db, session)
        await finishDiscord(db, session, await consumeDiscordState(db, session, state), user)
        await confirmDiscord(db, session, user.id, (await status()).confirmation)
        const writes = []
        let membership = 'absent'
        const bot = {
          async member() { return membership },
          async invite(who) {
            writes.push(['invite', who])
            return { code: 'fixture', createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600000).toISOString() }
          },
          async planRoom(_target, ids) { return ids[0] },
          async addRole(who, role) { writes.push(['role', who, role]); membership = 'assigned' },
          async findRoom() { return null },
          async createRoom(room) { writes.push(['room', room.userId, room.marker]); return id(11) },
          async verifyRoom(room, roomId) { return roomId === id(11) && room.userId === user.id },
        }
        const discord = () => runNextDiscord(db, config, () => bot, batch)
        assert.equal(await discord(), 'invite')
        membership = 'member'
        await checkDiscord(db, session)
        assert.equal(await discord(), 'ready')
        const ready = await status()
        assert.equal(ready.roomUrl, 'https://discord.com/channels/' + config.guildId + '/' + id(11))
        assert.equal(ready.lms, manual ? 'manual' : 'done')
        assert.equal(ready.card.status, 'missing')
        assert.equal(await card(true), 'checked')
        const updated = await status()
        assert.deepEqual(updated.card, { status: 'submitted', shipping: online ? 'provided' : 'pickup' })
        assert.equal(updated.cardUrl, undefined)
        assert.equal(updated.roomUrl, ready.roomUrl)
        for (const task of [welcome, run, discord]) assert.equal(await task(), 'empty')
        assert.deepEqual(messages.map(m => [m.kind, m.phone]), retry ? [[mode, phone], ['reissue', phone]] : [[mode, phone]])
        assert.deepEqual(writes, [['invite', user.id], ['role', user.id, section.roleId],
          ['room', user.id, 'regular27:' + scope.registrationId]])
        assert.deepEqual(effects.sent.map(b => b.amountWon), viaWeb ? [online ? 439000 : 839000] : [])
        if (!viaWeb) assert.deepEqual(effects.reads, [])
        assert.deepEqual(effects.created, [student])
        assert.deepEqual(effects.enrolled.map(g => g.lectureId), online ? [] : [101, 102])
        // The first-lesson adapter verifies the common library with this one pinned lesson.
        assert.deepEqual(effects.first, online && !manual
          ? [{ lectureId: 101, studentId: profile.id, weeklyLectureId: 211, studentPhone: student.studentPhone }] : [])
        assert.deepEqual(effects.all.map(g => g.weeklyLectureIds), online ? [] : [[211, 212], [221, 222]])
        const response = await regularAdmin(new Request(origin), { ...ports, discordSheet: sheetId, authed: async () => true })
        const { registrations } = await response.json()
        assert.equal(registrations.length, 1)
        const [row] = registrations
        assert.equal(row.id, scope.registrationId)
        assert.equal(row.paid, viaWeb || evidence?.kind === 'receipt' || evidence?.kind === 'external')
        assert.equal(row.lms.studentId, String(profile.id))
        assert.equal(row.welcome.status, delivery)
        assert.equal(row.welcome.recipientLast4, phone.slice(-4))
        assert.equal(row.discord.roomId, id(11))
        assert.equal(row.card.status, updated.card.status)
        assert.equal(row.card.shipping, updated.card.shipping)
      })
    }
  })
})

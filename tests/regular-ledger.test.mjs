import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'
import {
  adminBoard, confirmOnsite, previewWeb, registerWeb, reserveFirstBill, verifyFirstPayment,
} from '../.regular-build/lib/regular/ledger.js'

const online = {
  mode: 'online', classId: 'remote', enabled: true, tenantId: 'fixture', lectureId: '10', lessonId: '105',
}
const offline = { mode: 'offline', classId: 'sat', enabled: true, campus: '예시', schedule: '토 09:00' }
const offer = {
  productId: 'test', year: 2027, revision: 'v1', visible: true,
  onlineTuition: 13100, offlineTuition: 17350, textbookFee: 912,
  sections: [online, offline, { ...offline, enabled: false, classId: 'closed' }],
}
const student = { name: '검수 가', studentPhone: '01000000011', guardianPhone: '01000000021' }
const other = { name: '검수 나', studentPhone: '01000000012' }
const request = { student, classId: online.classId, payerPhone: '01000000031' }
const roster = { kind: 'roster', reference: '명단 1행' }
const receipt = { kind: 'receipt', reference: '검수용 결제 1', paidOn: '2027-01-10', amount: 5432 }
const feb25 = Date.parse('2027-02-25T10:00:00+09:00')
const mar1 = Date.parse('2027-02-28T15:00:00Z')
const mar9 = Date.parse('2027-03-09T10:00:00+09:00')
const account = 'fixture-account'
const billId = '12345678901234567890'
const rejects = code => error => error.code === code

// Always use a new in-memory database. Neither production variables nor provider clients are read.
describe('정규반 첫 등록과 수납', () => {
  const db = new PGlite()
  const one = async (sql, args) => (await db.query(sql, args)).rows[0]
  const counts = () => one(`SELECT
    (SELECT count(*)::int FROM regular27.students WHERE NOT preexisting) AS students,
    (SELECT count(*)::int FROM regular27.registrations) AS registrations,
    (SELECT count(*)::int FROM regular27.requests) AS requests,
    (SELECT count(*)::int FROM regular27.bills) AS bills,
    (SELECT count(*)::int FROM regular27.roster_jobs) AS jobs`)
  const saveOffer = value => db.query(
    'UPDATE regular27.intake SET offer=$1::jsonb, roster_imported_at=now()', [JSON.stringify(value)])
  const desk = async (who = student, evidence = roster) => {
    const { classes } = await adminBoard(db)
    assert.equal(classes.length, 1)
    assert.equal(classes[0].label, '예시 · 토 09:00')
    assert.equal('month' in classes[0], false)
    return { student: who, classId: classes[0].classId, evidence, checkedBy: '검수 담당자' }
  }
  const submit = async (input = request, key = randomUUID()) => {
    const { snapshot } = await previewWeb(db, input)
    return registerWeb(db, key, input, snapshot)
  }
  before(async () => {
    await db.exec(readFileSync(new URL('../db/regular/001_initial.sql', import.meta.url), 'utf8'))
    await db.exec(readFileSync(new URL('../db/regular/002_billing.sql', import.meta.url), 'utf8'))
    await db.exec(readFileSync(new URL('../db/regular/003_lms.sql', import.meta.url), 'utf8'))
  })
  after(async () => db.close())
  beforeEach(async () => {
    await db.exec(`TRUNCATE regular27.lms_grants, regular27.lms_jobs, regular27.roster_jobs, regular27.requests, regular27.bills,
      regular27.registrations, regular27.students;
      UPDATE regular27.intake SET next_number=8;
      INSERT INTO regular27.students(student_key,name,student_phone,guardian_phone,preexisting)
        VALUES ('R27-001','번호 미확인',NULL,'01000000001',true),
               ('R27-002','기등록','01000000002','01000000003',true);`)
    await saveOffer(offer)
  })

  it('초기 명단이 없거나 학년 설정이 잘못된 경우 새 학생을 만들지 않는다', async () => {
    const payload = await desk()
    await db.query('UPDATE regular27.intake SET roster_imported_at=NULL')
    await assert.rejects(previewWeb(db, request), rejects('NOT_READY'))
    await assert.rejects(confirmOnsite(db, randomUUID(), payload), rejects('NOT_READY'))
    for (const patch of [{ year: 2028 }, { month: '2026-12' }]) {
      await saveOffer({ ...offer, ...patch })
      await assert.rejects(previewWeb(db, request), rejects('OFFER_UNAVAILABLE'))
    }
    assert.equal((await counts()).students, 0)
  })

  it('명단 확인은 수납 여부를 미확인으로 두고 같은 학생의 재청구를 방지한다', async () => {
    const key = randomUUID()
    const raw = await desk()
    const first = await confirmOnsite(db, key, raw, feb25)
    assert.equal(first.duplicate, false)
    assert.equal(first.registration.studentKey, 'R27-008')
    assert.equal(first.registration.month, '2027-02')
    assert.equal(first.registration.paid, false)
    assert.equal(first.registration.rosterState, 'pending')
    assert.deepEqual((await adminBoard(db)).registrations, [first.registration])
    assert.deepEqual(await confirmOnsite(db, key, raw, mar1), { ...first, duplicate: true })
    await assert.rejects(confirmOnsite(db, randomUUID(), raw, mar1), rejects('ALREADY_REGISTERED'))
    await assert.rejects(confirmOnsite(db, key, { ...raw, evidence: receipt }), rejects('REPLAY_CONFLICT'))
    await assert.rejects(submit(), rejects('ALREADY_REGISTERED'))
    await assert.rejects(reserveFirstBill(db, first.registration.id, account, billId), rejects('BILL_REVIEW'))
    assert.deepEqual(await counts(), { students: 1, registrations: 1, requests: 1, bills: 0, jobs: 1 })
  })

  it('현장 수납 증빙 날짜를 유지하고 담당자 확정 시각의 한국 월에만 등록한다', async () => {
    const raw = await desk(other, receipt)
    const key = randomUUID()
    await assert.rejects(confirmOnsite(db, key, { ...raw, evidence: { ...receipt, paidOn: '9999-01-01' } }),
      rejects('CHECK_DATE'))
    const first = await confirmOnsite(db, key, raw, mar1)
    assert.equal(first.registration.paid, true)
    assert.equal(first.registration.month, '2027-03')
    const stored = await one(`SELECT paid_on::text, paid_amount, checked_by, textbook_fee, evidence
      FROM regular27.registrations WHERE id=$1`, [first.registration.id])
    assert.deepEqual(stored, {
      paid_on: receipt.paidOn, paid_amount: receipt.amount, checked_by: raw.checkedBy, textbook_fee: 0, evidence: receipt,
    })
    await assert.rejects(confirmOnsite(db, key, { ...raw, evidence: { ...receipt, amount: 123 } }),
      rejects('REPLAY_CONFLICT'))
    await saveOffer({ ...offer, revision: 'v2' })
    assert.deepEqual(await confirmOnsite(db, key, raw, Date.parse('2027-04-01T00:00:00+09:00')), { ...first, duplicate: true })
    assert.equal((await counts()).bills, 0)
  })

  it('동명이인과 번호 역할 충돌을 구분하고 본인 번호가 비어 있는 기존 명단을 보호한다', async () => {
    const aged = { studentPhone: '01000000099', name: '번호미확인' }
    await assert.rejects(submit({ ...request, student: aged }), rejects('IDENTITY_REVIEW'))
    await assert.rejects(confirmOnsite(db, randomUUID(), await desk(aged)), rejects('IDENTITY_REVIEW'))
    for (const phone of ['01000000001', '01000000002', '01000000003']) {
      for (const field of ['studentPhone', 'guardianPhone']) {
        await assert.rejects(submit({ ...request, student: { ...student, [field]: phone } }), rejects('IDENTITY_REVIEW'))
      }
    }
    await assert.rejects(submit({ ...request, student: { name: '기등록', studentPhone: '01000000002' } }),
      rejects('ALREADY_REGISTERED'))
    assert.equal((await counts()).students, 0)
    // A payer may already be on the roster. Their phone must never select the student's identity.
    await submit({ ...request, payerPhone: '01000000002' })
    await assert.rejects(submit({ ...request, student: { ...other, guardianPhone: student.guardianPhone } }),
      rejects('IDENTITY_REVIEW'))
    const second = await confirmOnsite(db, randomUUID(), await desk({ ...other, name: student.name }), feb25)
    assert.equal(second.registration.studentKey, 'R27-009')
    assert.deepEqual((await db.query('SELECT student_key, student_phone FROM regular27.students ORDER BY student_key')).rows,
      [['R27-001', null], ['R27-002', '01000000002'], ['R27-008', student.studentPhone], ['R27-009', other.studentPhone]]
        .map(([student_key, student_phone]) => ({ student_key, student_phone })))
  })

  it('웹의 첫 차시와 현장 반 시간 변경은 재확인 전까지 접수하지 않는다', async () => {
    const { snapshot } = await previewWeb(db, request)
    const raw = await desk()
    await saveOffer({ ...offer, sections: [{ ...online, lessonId: '106' }, { ...offline, schedule: '토 13:00' }] })
    await assert.rejects(registerWeb(db, randomUUID(), request, snapshot), rejects('OFFER_CHANGED'))
    await assert.rejects(confirmOnsite(db, randomUUID(), raw), rejects('CLASS_CHANGED'))
    await saveOffer({ ...offer, revision: 'v2' })
    await assert.rejects(registerWeb(db, randomUUID(), request, snapshot), rejects('OFFER_CHANGED'))
    await assert.rejects(confirmOnsite(db, randomUUID(), raw), rejects('CLASS_CHANGED'))
    assert.deepEqual(await counts(), { students: 0, registrations: 0, requests: 0, bills: 0, jobs: 0 })
  })

  it('웹 확인 재시도는 서식이나 속성 순서에 무관하고 다른 연락처에는 같은 키를 쓸 수 없다', async () => {
    const key = randomUUID()
    const { snapshot } = await previewWeb(db, request)
    await assert.rejects(registerWeb(db, 'invalid', request, snapshot), rejects('INVALID_KEY'))
    const first = await registerWeb(db, key, request, snapshot)
    await assert.rejects(submit(), rejects('ALREADY_REGISTERED'))
    await assert.rejects(registerWeb(db, key, { ...request, payerPhone: '01000000032' }, snapshot), rejects('REPLAY_CONFLICT'))
    await assert.rejects(confirmOnsite(db, key, await desk()), rejects('REPLAY_CONFLICT'))
    await saveOffer({ ...offer, revision: 'v2' })
    const retry = { classId: request.classId, payerPhone: '010-0000-0031', student: { ...student, name: '검수   가' } }
    assert.deepEqual(await registerWeb(db, key, retry, snapshot), { ...first, duplicate: true })
    assert.deepEqual(await counts(), { students: 1, registrations: 1, requests: 1, bills: 0, jobs: 0 })
  })

  it('같은 반과 가격이라도 다른 판매 상품으로 웹 신청을 전환하지 않는다',async()=>{
    await submit({...request,classId:offline.classId})
    await saveOffer({...offer,productId:'other'})
    await assert.rejects(confirmOnsite(db,randomUUID(),await desk()), rejects('BILL_REVIEW'))
    assert.equal((await counts()).jobs,0)
  })

  it('청구 전 웹 현강 신청을 현장 확인으로 전환하면 원 신청과 금액 근거만 남긴다', async () => {
    const key = randomUUID()
    const web = { ...request, classId: offline.classId }
    const first = await submit(web, key)
    assert.deepEqual((await adminBoard(db)).registrations, [])
    assert.equal((await one('SELECT month FROM regular27.registrations WHERE id=$1', [first.id])).month, null)
    const onsite = await confirmOnsite(db, randomUUID(), await desk(), mar1)
    assert.equal(onsite.registration.id, first.id)
    assert.equal(onsite.registration.month, '2027-03')
    assert.equal(onsite.registration.source, 'onsite')
    assert.equal(onsite.registration.paid, false)
    const saved = await one('SELECT web_quote, textbook_fee FROM regular27.registrations WHERE id=$1', [first.id])
    assert.equal(saved.web_quote.total, offer.offlineTuition + offer.textbookFee)
    assert.equal(saved.textbook_fee, 0)
    assert.deepEqual(await submit(web, key), { ...first, duplicate: true })
    await assert.rejects(reserveFirstBill(db, first.id, account, billId), rejects('BILL_REVIEW'))
    assert.deepEqual(await counts(), { students: 1, registrations: 1, requests: 2, bills: 0, jobs: 1 })
  })

  it('온라인 접수·변경된 현강·청구 예약된 현강은 바로 현장 확정으로 돌리지 않는다', async () => {
    const remote = await submit()
    await assert.rejects(confirmOnsite(db, randomUUID(), await desk()), rejects('IDENTITY_REVIEW'))
    const first = await submit({ ...request, classId: offline.classId, student: other })
    await saveOffer({ ...offer, offlineTuition: offer.offlineTuition + 1 })
    await assert.rejects(confirmOnsite(db, randomUUID(), await desk(other)), rejects('BILL_REVIEW'))
    await saveOffer(offer)
    const locked = await reserveFirstBill(db, first.id, account, billId)
    assert.equal(locked.total, offer.offlineTuition + offer.textbookFee)
    await assert.rejects(confirmOnsite(db, randomUUID(), await desk(other, receipt), feb25), rejects('BILL_REVIEW'))
    await assert.rejects(reserveFirstBill(db, first.id, account, billId), rejects('BILL_REVIEW'))
    // A duplicate provider number must also roll back the attempted state change on the other order.
    await assert.rejects(reserveFirstBill(db, remote.id, account, billId), rejects('23505'))
    assert.equal((await one('SELECT state FROM regular27.registrations WHERE id=$1', [remote.id])).state, 'waiting')
    assert.deepEqual(await counts(), { students: 2, registrations: 2, requests: 2, bills: 1, jobs: 0 })
  })

  for (const [section, amountWon] of [[online, 14012], [offline, 18262]]) {
    for (const [paidAt, paidOn] of [['2027-02-28T14:59:59Z', '2027-02-28'], ['2027-02-28T15:00:00Z', '2027-03-01']]) {
      it(`웹 ${section.mode} 신청 · 한국 기준 ${paidOn} 승인 월을 재조회 후에도 유지한다`, async () => {
        const { id } = await submit({ ...request, classId: section.classId })
        await db.query("UPDATE regular27.registrations SET created_at='2027-02-28T12:00:00+09:00' WHERE id=$1", [id])
        await reserveFirstBill(db, id, account, billId)
        await db.query("UPDATE regular27.bills SET reserved_at='2027-02-28T12:01:00+09:00' WHERE registration_id=$1", [id])
        const provider = { accountId: account, read: async () => ({ state: 'F', billId, amountWon, paidAt }) }
        assert.equal(await verifyFirstPayment(db, id, provider, mar9), 'confirmed')
        assert.equal(await verifyFirstPayment(db, id, provider, Date.parse('2027-04-01T00:00:00Z')), 'confirmed')
        assert.deepEqual(await one('SELECT section, month, paid_on::text FROM regular27.registrations WHERE id=$1', [id]),
          { section, month: paidOn.slice(0, 7), paid_on: paidOn })
        assert.equal((await counts()).jobs, 1)
      })
    }
  }

  it('처음 확정한 금액과 차시를 보존하고 정확히 검증한 승인 건만 명단에 한 번 적재한다', async () => {
    const { id } = await submit()
    const total = offer.onlineTuition + offer.textbookFee
    await saveOffer({ ...offer, revision: 'v2', onlineTuition: 100, sections: [{ ...online, lessonId: '106' }] })
    const frozen = await reserveFirstBill(db, id, account, billId)
    assert.equal(frozen.total, total)
    assert.equal('month' in frozen, false)
    assert.deepEqual(frozen.section, online)
    await db.query("UPDATE regular27.bills SET reserved_at='2027-02-24T12:00:00+09:00' WHERE registration_id=$1", [id])
    const paidAt = new Date(feb25).toISOString()
    const accepted = { state: 'F', billId, amountWon: total, paidAt }
    const verify = patch => verifyFirstPayment(db, id, {
      accountId: account,
      async read(value) { assert.equal(value, billId); return { ...accepted, ...patch } },
    }, mar9)
    const unread = { accountId: 'different', async read() { assert.fail('unexpected lookup') } }
    await assert.rejects(verifyFirstPayment(db, id, unread), rejects('PAYMENT_REVIEW'))
    for (const patch of [{ state: 'UNKNOWN' }, { state: 'D' }, { state: 'C' }, { billId: '99999999999999999999' },
      { amountWon: total - 1 }, { paidAt: null }, { paidAt: '2000-01-01T00:00Z' }, { paidAt: '2999-01-01T00:00Z' }]) {
      await assert.rejects(verify(patch), rejects('PAYMENT_REVIEW'))
    }
    assert.equal(await verify({ state: 'W', paidAt: null }), 'waiting')
    assert.equal((await one('SELECT month FROM regular27.registrations WHERE id=$1', [id])).month, null)
    assert.equal((await counts()).jobs, 0)
    assert.equal(await verify({}), 'confirmed')
    assert.equal(await verifyFirstPayment(db, id, { ...unread, accountId: account }, mar9), 'confirmed')
    const { registrations } = await adminBoard(db)
    assert.equal(registrations.length, 1)
    assert.equal(registrations[0].month, '2027-02')
    assert.deepEqual(await one('SELECT section, paid_on::text FROM regular27.registrations WHERE id=$1', [id]),
      { section: online, paid_on: '2027-02-25' })
    assert.equal(registrations[0].paid, true)
    await assert.rejects(submit(), rejects('ALREADY_REGISTERED'))
    assert.deepEqual(await counts(), { students: 1, registrations: 1, requests: 1, bills: 1, jobs: 1 })
  })
})

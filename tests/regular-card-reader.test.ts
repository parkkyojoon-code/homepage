import assert from 'node:assert/strict'
import test, { beforeEach } from 'node:test'
import type { SheetsApi } from '../lib/daechion/sheets-publisher'
import { cardConfig, readCards, verifyCardSource, type CardStudent } from '../lib/regular/card-reader'

beforeEach(t => {
  assert.ok('mock' in t)
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-01-05T03:00:00Z') })
})

const student: CardStudent = {
  studentKey: 'R27-008', name: '가상 학생', studentPhone: '01000000001', guardianPhone: '01000000002',
  classId: 'web', mode: 'online', classLabel: '온라인',
}
const onsite: CardStudent = {
  studentKey: 'R27-009', name: '현장 학생', studentPhone: '01000000003', guardianPhone: null,
  classId: 'room', mode: 'offline', classLabel: '현강',
}
const config = cardConfig({
  spreadsheetId: 'only_a_synthetic_response_file', sheetId: 0, title: "학생's 응답 & 설문",
  startsAt: '2026-12-01T00:00:00+09:00',
  headers: {
    timestamp: '응답 시각', name: '본인 이름', studentPhone: { title: '학생 휴대폰 번호', column: 5 },
    guardianPhone: '학부모님 연락처', class: '수업 지역', address: {
      name: '학생 이름', postalCode: '우편번호', street: '배송 받을 주소', detail: '배송 받을 상세 주소',
      studentPhone: { title: '학생 휴대폰 번호', column: 27 },
    },
  },
  classAnswers: { web: ['온라인 수강생', '온라인'], room: ['실습반'] },
})
const alphabet = ['A', 'K', 'E', 'G', 'B', 'M', 'N', 'O', 'P', 'AA']
const indices = [0, 10, 4, 6, 1, 12, 13, 14, 15, 26]
const headers = ['timestamp', 'name', 'studentPhone', 'guardianPhone', 'class',
  'addressee', 'postalCode', 'street', 'detail', 'deliveryPhone'] as const
const titlesByIndex = ['응답 시각', '본인 이름', '학생 휴대폰 번호', '학부모님 연락처', '수업 지역',
  '학생 이름', '우편번호', '배송 받을 주소', '배송 받을 상세 주소', '학생 휴대폰 번호']
type Value = string | number | null
type Row = Record<typeof headers[number], Value>
const response: Row = {
  timestamp: 46357, name: '  가상   학생 ', studentPhone: 1000000001, guardianPhone: '+82 10-0000-0002',
  class: '온라인 수강생', addressee: student.name, postalCode: '01234', street: '가상 배송지 원문',
  detail: '가상 상세주소', deliveryPhone: '010-0000-0001',
}
const second: Row = {
  timestamp: 46388.5, name: onsite.name, studentPhone: '010-0000-0003', guardianPhone: onsite.studentPhone,
  class: '실습반', addressee: null, postalCode: null, street: null, detail: null, deliveryPhone: null,
}
const submitted = { status: 'submitted', reason: null, shipping: 'provided' }
const missing = { status: 'missing', reason: null, shipping: 'pending' }

function cell(value: Value): { userEnteredValue?: Record<string, Value> } {
  if (value === null) return {}
  return { userEnteredValue: typeof value === 'number' ? { numberValue: value } : { stringValue: value } }
}

function sheet(rows: Row[], ranges: string[]) {
  const titles = Array.from({ length: 27 }, () => cell(null))
  titles[3] = cell('무관한 다른 문항')
  titlesByIndex.forEach((h, i) => { titles[indices[i]] = cell(h) })
  const data = ranges.map(range => {
    if (range.endsWith('!1:1')) return { rowData: [{ values: titles }] }
    const i = alphabet.findIndex(letter => range.endsWith('!' + letter + ':' + letter))
    const col = indices[i]
    return { startColumn: col || undefined, rowData: [
      { values: [titles[col]] },
      ...rows.map(row => ({ values: [cell(row[headers[i]])] })),
    ] }
  })
  return {
    spreadsheetId: config.spreadsheetId, properties: { timeZone: 'Asia/Seoul' },
    sheets: [{ properties: {
      sheetId: config.sheetId, title: config.title, sheetType: 'GRID',
      gridProperties: { rowCount: 1000, columnCount: 27 },
    }, data }],
  }
}

function fixture(rows: Row[], alter?: (data: ReturnType<typeof sheet>, step: number) => void) {
  const calls: { method: string; path: string; body?: unknown; ranges: string[] }[] = []
  const api: SheetsApi = {
    async call(method, path, body) {
      const ranges = new URLSearchParams(path.split('?')[1]).getAll('ranges')
      calls.push({ method, path, body, ranges })
      const data = sheet(rows, ranges)
      alter?.(data, calls.length)
      return data
    },
  }
  return { api, calls }
}

async function check(rows: Row[], target = student, settings = config) {
  const results = await readCards(fixture(rows).api, settings, [target])
  return results.get(target.studentKey)
}

test('reads verified columns by exact header, never sends contact data or returns raw cells', async () => {
  const { api, calls } = fixture([response, second])
  const results = await readCards(api, config, [student, onsite])
  assert.deepEqual(Array.from(results), [
    [student.studentKey, submitted],
    [onsite.studentKey, { status: 'submitted', reason: null, shipping: 'pickup' }],
  ])
  const prefix = "'학생''s 응답 & 설문'!"
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0].ranges, [prefix + '1:1'])
  assert.deepEqual(calls[1].ranges, [prefix + '1:1', ...alphabet.map(l => prefix + l + ':' + l)])
  for (const { method, body, path } of calls) {
    assert.equal(method, 'GET')
    assert.equal(body, undefined)
    assert.equal(path.split('?')[0], '/spreadsheets/' + config.spreadsheetId)
    assert.match(path, /userEnteredValue/)
    assert.doesNotMatch(decodeURIComponent(path), /가상|01000000001|배송 받을 주소/)
  }
})

test('Seoul serial, Korean midnight/noon and unambiguous ISO offset have the same enrollment boundary', async () => {
  for (const timestamp of [46357, '2026. 12. 1. 오전 12:00:00', '2026-11-30T15:00:00Z', 46388]) {
    assert.deepEqual(await check([{ ...response, timestamp }]), submitted)
  }
  const noon = { ...config, startsAt: '2026-12-01T12:00:00+09:00' }
  for (const timestamp of [46357.5, '2026. 12. 1 오후 12:00:00']) {
    assert.deepEqual(await check([{ ...response, timestamp }], student, noon), submitted)
  }
  assert.deepEqual(await check([{ ...response, timestamp: 46357.5 - 1 / 86400 }], student, noon), missing)
  const old = { ...response, timestamp: '2026-11-30T23:59:59+09:00', class: '실습반' }
  assert.deepEqual(await check([old]), missing)
  assert.deepEqual(await check([old, response]), submitted)
  for (const timestamp of [null, '2026. 11. 31. 오후 1:00:00', '2027-01-01T00:00:00', '2030-01-01T00:00:00Z']) {
    assert.deepEqual(await check([{ ...response, timestamp }]), { status: 'review', reason: 'invalid', shipping: 'pending' })
  }
})

test('a guardian, swapped roles, a name or an ambiguous response cannot establish identity', async () => {
  for (const change of [
    { name: '동명이인' }, { studentPhone: '01000000008' }, { studentPhone: null },
    { studentPhone: '연락처 01000000001' }, { studentPhone: 10.00000001 },
    { guardianPhone: null }, { guardianPhone: '01000000005' },
    { studentPhone: student.guardianPhone, guardianPhone: student.studentPhone },
    { ...second, guardianPhone: student.guardianPhone },
    { ...second, name: student.name },
  ]) {
    assert.deepEqual(await check([{ ...response, ...change }]), { status: 'review', reason: 'identity', shipping: 'pending' })
  }
  assert.deepEqual(await check([{ ...response, guardianPhone: student.studentPhone }]), submitted)
  assert.deepEqual(await check([second]), missing)
  for (const other of [response, { ...response, street: null }, { ...second, name: student.name }]) {
    assert.deepEqual(await check([response, other]), { status: 'review', reason: 'duplicate', shipping: 'pending' })
  }
  const sibling = { ...onsite, guardianPhone: student.guardianPhone }
  const shared = await readCards(fixture([response]).api, config, [student, sibling])
  assert.deepEqual(Array.from(shared.values(), r => r.reason), ['identity', 'identity'])
})

test('동명이인도 본인 번호가 다르면 각자의 카드와 배송지만 판정하고 실제 충돌은 보류한다', async () => {
  const other = { ...student, studentKey: 'R27-010', studentPhone: '01000000003', guardianPhone: '01000000004' }
  const otherResponse = { ...response, studentPhone: other.studentPhone, guardianPhone: other.guardianPhone,
    deliveryPhone: other.studentPhone }
  const pair = async (rows: Row[], b = other) =>
    Array.from((await readCards(fixture(rows).api, config, [student, b])).values())
  assert.deepEqual(await pair([response]), [submitted, missing])
  assert.deepEqual(await pair([otherResponse, response]), [submitted, submitted])
  assert.deepEqual(await pair([response, otherResponse, otherResponse]), [
    submitted, { status: 'review', reason: 'duplicate', shipping: 'pending' },
  ])
  const hold = { status: 'review', reason: 'identity', shipping: 'pending' }
  assert.deepEqual(await pair([{ ...response, guardianPhone: other.guardianPhone }]), [hold, hold])
  assert.deepEqual(await pair([response], { ...other, studentPhone: student.studentPhone }), [hold, hold])
  assert.deepEqual(await pair([{ ...response, deliveryPhone: other.studentPhone }]), [hold, missing])
})

test('연결 검수는 확정 학생 없이도 원본을 읽고 공백 행을 제외한 집계만 돌려준다', async () => {
  const old = { ...response, timestamp: 46200 }
  const empty = { ...second, timestamp: null, name: null, studentPhone: null }
  const { api, calls } = fixture([old, empty, response, { ...second, timestamp: '입력 오류' }])
  const locked = { ...config, requirePriorResponse: true }
  assert.deepEqual(await verifyCardSource(api, locked), { checkedColumns: 10, prior: 1, current: 1, needsReview: 1 })
  assert.equal(calls.length, 2)
  assert.ok(calls.every(c => c.method === 'GET' && !c.body))
  await assert.rejects(verifyCardSource(fixture([]).api, locked), /CARD_READ_UNCONFIRMED/)
  await assert.rejects(readCards(fixture([response]).api, locked, [student]), /CARD_READ_UNCONFIRMED/)
  assert.deepEqual(await check([old], student, locked), missing)
})

test('등록 전 응답의 배송지에 남은 수식과 체크박스는 올해 온라인·현강 카드 조회를 막지 않는다', async () => {
  const old = { ...response, timestamp: '2026-11-30T23:59:59+09:00' }
  const locked = { ...config, requirePriorResponse: true }
  for (const value of [{formulaValue: '=TRIM(O2)'}, {boolValue: true}]) {
    const data = (previous: Row, field = 8) => fixture([response,second,previous], (doc, step) => {
      if (step === 2) Object.assign(doc.sheets[0].data[field].rowData[3].values[0], {userEnteredValue:value})
    }).api
    assert.deepEqual(await verifyCardSource(data(old),locked), {checkedColumns:10,prior:1,current:2,needsReview:0})
    const results = await readCards(data(old),locked,[student,onsite])
    assert.deepEqual(results.get(student.studentKey), submitted)
    assert.deepEqual(results.get(onsite.studentKey), {status:'submitted',reason:null,shipping:'pickup'})
    // A formula is never an authoritative timestamp, proof of prior identity,
    // or a literal answer at the first instant of this year's intake.
    await assert.rejects(readCards(data(old,1),config,[student]), /CARD_READ_UNCONFIRMED/)
    await assert.rejects(readCards(data(old,3),locked,[student]), /CARD_READ_UNCONFIRMED/)
    for (const timestamp of [null,'날짜 불명',config.startsAt])
      await assert.rejects(readCards(data({...old,timestamp}),config,[student]), /CARD_READ_UNCONFIRMED/)
  }
})

test('홈페이지의 새 현강 ID는 등록 반과 지역이 하나로 일치할 때만 연결한다', async () => {
  const active = { classId: 'room', mode: 'offline', campus: '대치', schedule: '토요일', enabled: true }
  const mapped = { ...config, classAnswers: { web: ['온라인 수강생'] }, campusAnswers: { 대치: ['서울 대치'] } }
  const studentInClass = { ...onsite, classLabel: '대치 · 토요일' }
  const read = async (sections: unknown[], answer = '서울 대치') => {
    const { api } = fixture([{ ...second, class: answer }])
    return (await readCards(api, mapped, [studentInClass], sections)).get(onsite.studentKey)
  }
  assert.deepEqual(await read([active]), { status: 'submitted', shipping: 'pickup', reason: null })
  assert.equal((await read([active], '서울 대치, 인천 송도'))?.reason, 'class')
  assert.equal((await read([active, { ...active, classId: 'other', schedule: '일요일' }]))?.reason, 'class')
  assert.equal((await read([{ ...active, enabled: false }]))?.reason, 'class')
  assert.equal((await read([{ ...active, schedule: '다른 날' }]))?.reason, 'class')
  assert.equal((await read([]))?.reason, 'class')
  assert.deepEqual(mapped.classAnswers, { web: ['온라인 수강생'] })
})

test('오페론 현강 네 곳은 학생카드의 해당 지역 한 곳만 일치할 때 대조를 통과한다', async () => {
  const campusAnswers = { 대치: ['서울 대치'], 송도: ['인천 송도'], 부산: ['부산 센텀'], 일산: ['경기 일산'] }
  const mapped = cardConfig({ ...config, classAnswers: { online: ['온라인 수강생'] }, campusAnswers })
  const sections = Object.keys(campusAnswers).map((campus, i) => ({
    classId: 'campus-' + i, campus, mode: 'offline', schedule: '미정 · 미정', enabled: true,
  }))
  for (const section of sections) {
    const registered = { ...onsite, classId: section.classId, classLabel: section.campus + ' · ' + section.schedule }
    for (const [campus, [answer]] of Object.entries(campusAnswers)) {
      const { api } = fixture([{ ...second, class: answer }])
      const card = (await readCards(api, mapped, [registered], sections)).get(onsite.studentKey)
      if (section.campus === campus) assert.deepEqual(card, { status: 'submitted', shipping: 'pickup', reason: null })
      else assert.equal(card?.reason, 'class')
    }
  }
})

test('exact class labels only, including when two classes share one answer', async () => {
  for (const answer of ['실습반', '온라인 수강생 (기타)', '실습반, 온라인 수강생', null]) {
    assert.deepEqual(await check([{ ...response, class: answer }]), { status: 'review', reason: 'class', shipping: 'pending' })
  }
  const ambiguous = { ...config, classAnswers: { ...config.classAnswers, another: ['온라인 수강생'] } }
  assert.equal((await check([response], student, ambiguous))?.reason, 'class')
  assert.deepEqual(await check([{ ...second, class: '온라인' }], onsite),
    { status: 'review', reason: 'class', shipping: 'pickup' })
})

test('unconfigured address stays pending, a blank answer needs completion, onsite always picks up', async () => {
  const settings = { ...config, headers: { ...config.headers, address: null } }
  const { api, calls } = fixture([response])
  assert.deepEqual((await readCards(api, settings, [student])).get(student.studentKey), { ...submitted, shipping: 'pending' })
  assert.ok(calls[1].ranges.every(range => !range.endsWith('!AA:AA')))
  for (const field of ['addressee', 'postalCode', 'street', 'detail', 'deliveryPhone']) {
    assert.deepEqual(await check([{ ...response, [field]: null }]), { ...submitted, shipping: 'incomplete' })
  }
  for (const postalCode of [1234, '12 345', '123456', '우편번호']) {
    assert.deepEqual(await check([{ ...response, postalCode }]), { ...submitted, shipping: 'incomplete' })
  }
  for (const detail of ['', '   ', '없음', '-']) {
    assert.deepEqual(await check([{ ...response, detail }]), { ...submitted, shipping: 'incomplete' })
  }
  for (const mismatch of [{ addressee: onsite.name }, { deliveryPhone: onsite.studentPhone }]) {
    assert.deepEqual(await check([{ ...response, ...mismatch }]), { status: 'review', reason: 'identity', shipping: 'pending' })
  }
  assert.deepEqual(await check([], onsite), { ...missing, shipping: 'pickup' })
  const pickup = fixture([second])
  await readCards(pickup.api, config, [onsite])
  assert.equal(pickup.calls[1].ranges.length, 6)
  assert.ok(config.headers.address)
})

test('an unpinned, shifted or second-page phone cannot substitute for the first-page phone', async () => {
  const failure = { message: 'CARD_READ_UNCONFIRMED' }
  const title = '학생 휴대폰 번호'
  for (const studentPhone of [title, { title, column: 6 }, { title, column: 27 }]) {
    const source = { ...config, headers: { ...config.headers, studentPhone, address: null } }
    const { api, calls } = fixture([response])
    await assert.rejects(readCards(api, source, [student]), failure)
    assert.equal(calls.length, 1)
  }
  const shifted = fixture([response], data => {
    const row = data.sheets[0].data[0].rowData[0].values
    row[3] = cell('우편번호')
    row[13] = cell(null)
  })
  await assert.rejects(readCards(shifted.api, config, [student]), failure)
  assert.equal(shifted.calls.length, 1)
})

test('wrong settings, paths, changed layouts, partial grids and provider failures never mean missing', async () => {
  for (const invalid of [
    { spreadsheetId: '../some_other_file_not_allowed' }, { sheetId: -1 }, { title: '' },
    { startsAt: '2026-12-01' }, { startsAt: '2026-11-31T00:00:00Z' },
    { headers: { ...config.headers, address: config.headers.name } },
    { headers: { ...config.headers, studentPhone: '학생 휴대폰 번호' } },
    { headers: { ...config.headers, studentPhone: { title: '학생 휴대폰 번호', column: 28 } } },
    { headers: { ...config.headers, address: undefined } }, { classAnswers: {} },
  ]) assert.throws(() => cardConfig({ ...config, ...invalid }), { message: 'INVALID_CARD_CONFIG' })
  const failure = { message: 'CARD_READ_UNCONFIRMED' }
  await assert.rejects(readCards({ async call() { throw Error('가상 배송지 원문') } }, config, [student]), failure)
  await assert.rejects(check([response], student, { ...config, startsAt: '2030-12-01T00:00:00Z' }), failure)
  type Sheet = ReturnType<typeof sheet>
  const changes: ((data: Sheet) => void)[] = [
    d => { d.spreadsheetId = 'a_different_file' },
    d => { d.properties.timeZone = 'UTC' },
    d => { d.sheets[0].properties.sheetId = 3 },
    d => { d.sheets[0].properties.title = '변경된 탭' },
    d => { d.sheets[0].properties.gridProperties.rowCount = 10001 },
    d => { d.sheets[0].properties.gridProperties.columnCount = 26 },
    d => { d.sheets[0].data[0].rowData[0].values[3] = cell('본인 이름') },
    d => { d.sheets[0].data[0].rowData[0].values[3] = cell('학생 휴대폰 번호') },
    d => { d.sheets[0].data[0].rowData[0].values[26] = cell('다른 주소') },
    d => { d.sheets[0].data.pop() },
    d => { d.sheets[0].data[1].rowData = [] },
    d => { d.sheets[0].data[2].rowData[0].values[0] = cell('다른 이름') },
    d => { d.sheets[0].data[3].rowData[1].values[0] = { userEnteredValue: { formulaValue: '=1' } } },
    d => { d.sheets[0].data[4].startColumn = 5 },
  ]
  for (const change of changes) {
    const { api } = fixture([response], (data, step) => { if (step === 2) change(data) })
    await assert.rejects(readCards(api, config, [student]), failure)
  }
})

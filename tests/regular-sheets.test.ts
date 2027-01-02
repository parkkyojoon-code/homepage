import test from 'node:test'
import assert from 'node:assert/strict'
import {publishRoster} from '../lib/regular/sheets'
import {fixture,entry,otherId,target} from './regular-fixture'

test('자동 등록은 수납과 별도로 관리자에서 확인하며 시트에 미등록으로 단정하지 않는다', async () => {
  const f = fixture()
  assert.equal(await f.publish({...entry, managedLms:true}), 'synced')
  assert.equal(f.all[1][6], '관리자 화면 참조')
  assert.equal(f.month[1][7], '관리자 화면 참조')
  for (const row of [f.all[1], f.month[1]]) assert.deepEqual(row.slice(8,10), ['관리자 화면 참조','관리자 화면 참조'])
})

test('one atomic onsite confirmation appends to both tabs, with no payment or access assumption', async () => {
  const f = fixture()
  assert.equal(await f.publish(), 'synced')
  assert.equal(f.calls(), 5)
  assert.equal(f.writes.length, 1)
  assert.deepEqual(f.all[1], [entry.studentKey,entry.studentName,entry.studentPhone,entry.guardianPhone,
    '2027년 1월','명단 확인','미확인','','미확인','미확인','입력됨',''])
  assert.deepEqual(f.month[1], [entry.studentKey,entry.studentName,'현강',entry.classLabel,'','홈페이지 청구 없음',
    '미확인','미등록','미확인','미확인','입력됨','','','',''])
  const written = f.writes[0].flatMap(c => c.appendCells && [target.masterGid,target.monthGid].includes(c.appendCells.sheetId)
    ? [c.appendCells.rows[0].values] : [])
  assert.equal(f.history.length,2)
  assert.equal(f.history[1][1],entry.studentKey+'#1')
  assert.deepEqual(written.map(cells => cells.flatMap((v, i) => v.userEnteredValue?.formulaValue ? [i] : [])), [[1,2,3,5,10],[1,6,8,9,10,12,13,14]])
  for (const i of [1,8,9,10]) {
    const formula = written[1][i].userEnteredValue?.formulaValue ?? ''
    assert.ok(formula.includes('ROW()') && formula.includes('COUNTIF(') && formula.includes(',' + (i + 1) + ',FALSE)'))
  }
  assert.equal(await f.publish(), 'synced')
  assert.equal(f.writes.length, 1)
})

test('paid website entries and separate onsite receipts preserve literal text and distinct billing status', async () => {
  for (const web of [false, true]) {
    const f = fixture()
    const name = '=SUM(1,2)', label = '=HYPERLINK("example")'
    assert.equal(await f.publish({ source: web ? 'web' : 'onsite', mode: web ? 'online' : 'offline',
      studentName: name, classLabel: label, tuition: 290000, paid: true }), 'synced')
    assert.equal(f.all[1][5], web ? '홈페이지 결제' : '별도 수납')
    assert.deepEqual(f.month[1].slice(2, 7), [web ? '온라인' : '현강',label,290000,web ? '발송 완료' : '홈페이지 청구 없음','확인'])
    const cells = f.writes[0].flatMap(r => r.appendCells?.rows.flatMap(row=>row.values) ?? [])
    for (const value of [name, label, entry.studentPhone]) assert.ok(cells.some(c => c.userEnteredValue?.stringValue === value))
  }
})

test('identity conflicts including guardian-only, role swap, missing number and manual monthly rows require review', async () => {
  for (const old of [
    ['R27-001', '다른 학생', '', '010-0000-0028'],
    ['R27-002', '다른 학생', 1000000028, ''],
    ['R27-003', '다른 학생', '', '010 0000 0008'],
    ['R27-004', entry.studentName, '', '01000000004'],
    [entry.studentKey, '다른 학생', entry.studentPhone],
    [entry.studentKey, entry.studentName, entry.studentPhone, '01000000099'],
  ]) {
    const f = fixture()
    f.all.push(old)
    assert.equal(await f.publish(), 'review')
    assert.equal(f.writes.length, 0)
  }
  const f = fixture()
  f.month.push([entry.studentKey, entry.studentName, '현강'])
  assert.equal(await f.publish(), 'review')
  assert.equal(f.writes.length, 0)
})

test('reuses a matching existing master only, leaving staff columns and the previous guardian intact', async () => {
  const f = fixture()
  const prior = [entry.studentKey,entry.studentName,'010-0000-0008','010-0000-0028','2027년 1월','명단 확인','있음','','제출','연결','입력됨','보존']
  f.all.push([...prior])
  assert.equal(await f.publish({ guardianPhone: null }), 'synced')
  assert.equal(f.all.length, 2)
  assert.deepEqual(f.all[1], prior)
  assert.equal(f.writes.length, 1)
  assert.ok(f.writes[0].some(x=>x.appendCells?.sheetId===target.monthGid))
  assert.ok(f.writes[0].every(x=>x.appendCells?.sheetId!==target.masterGid))
})

test('재시도 시 첫 수강월이 같은 시트 날짜만 인정하고 다른 월이나 숫자 문자열은 덮어쓰지 않는다', async () => {
  const f = fixture()
  f.info[1].title = '2027년 2월'
  const publish = () => f.publish({month:'2027-02'})
  f.flags.lostReply = true
  await assert.rejects(publish(), {message:'REGULAR_ROSTER_WRITE_UNCONFIRMED'})
  f.flags.lostReply = false
  for (const valid of ['2027년 2월', 46419, 46446.9999]) {
    f.all[1][4] = valid
    assert.equal(await publish(), 'synced')
  }
  for (const invalid of ['2027년 1월', '46419', 46418.9999, 46447, '']) {
    f.all[1][4] = invalid
    assert.equal(await publish(), 'review')
  }
  assert.equal(f.writes.length, 1)
  assert.equal(f.all.length, 2)
  assert.equal(f.month.length, 2)
})

test('a lost response never publishes a second copy; an altered or missing monthly row is held', async () => {
  const f = fixture()
  f.flags.lostReply = true
  await assert.rejects(f.publish(), { message: 'REGULAR_ROSTER_WRITE_UNCONFIRMED' })
  f.flags.lostReply = false
  assert.equal(await f.publish(), 'synced')
  assert.equal(await f.publish({ id: otherId }), 'review')
  f.month[1][3] = '직접 변경한 반'
  assert.equal(await f.publish(), 'review')
  f.month.pop()
  assert.equal(await f.publish(), 'review')
  assert.equal(f.writes.length, 1)
})

test('invalid bindings, stale tab names, changed headers and bounded reads fail closed', async () => {
  const bad = fixture()
  assert.equal(await publishRoster(bad.api, { ...target, monthGid: 0 }, entry), 'review')
  assert.equal(await publishRoster(bad.api, { ...target, spreadsheetId: '../wrong_document' }, entry), 'review')
  assert.equal(await bad.publish({ studentKey: 'R27-007' }), 'review')
  assert.equal(await bad.publish({ month: '2026-01' }), 'review')
  assert.equal(await bad.publish({ studentPhone: '' }), 'review')
  assert.equal(await bad.publish({ source: 'web', paid: false }), 'review')
  assert.equal(bad.calls(), 0)
  for (const alter of [
    (f: ReturnType<typeof fixture>) => { f.info[0].sheetId = 10 },
    (f: ReturnType<typeof fixture>) => { f.info[1].title = '2027년 2월' },
    (f: ReturnType<typeof fixture>) => { f.info[1].gridProperties.rowCount = 10001 },
    (f: ReturnType<typeof fixture>) => { f.month[0][4] = '다른 열' },
    (f: ReturnType<typeof fixture>) => { f.flags.staleHeader = true },
  ]) {
    const f = fixture()
    alter(f)
    assert.equal(await f.publish(), 'review')
    assert.equal(f.writes.length, 0)
  }
})

test('competing attempts cannot append duplicates, and a later retry verifies the existing projection', async () => {
  const f = fixture()
  const results = await Promise.allSettled([f.publish(), f.publish()])
  assert.ok(results.some(result => result.status === 'fulfilled' && result.value === 'synced'))
  assert.equal(f.month.length, 2)
  assert.equal(f.all.length, 2)
  assert.equal(await f.publish(), 'synced')
  f.month.push([...f.month[1]])
  assert.equal(await f.publish(), 'review')
})

test('sanitizes read failure and cannot report success without read-back proof', async () => {
  const f = fixture()
  f.flags.readFailure = true
  await assert.rejects(f.publish(), { message: 'REGULAR_ROSTER_READ_UNCONFIRMED' })
  assert.equal(f.writes.length, 0)
  f.flags.readFailure = false
  f.flags.silentlyLost = true
  assert.equal(await f.publish(), 'review')
  assert.equal(f.writes.length, 1)
})

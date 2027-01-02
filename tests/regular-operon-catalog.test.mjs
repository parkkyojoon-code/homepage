import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { PGlite } from '@electric-sql/pglite'
import {
  OperonError, getOperonCatalog, hideOperon, makeOperon, operonSettings,
  readOperon, saveOperon, studentOffer,
} from '../.regular-build/lib/regular/operon.js'
import { operon, operonId } from '../.regular-build/lib/regular/public.js'

const classes = [
  { classId: 'A', campus: '검수관', schedule: '토요반 09시' },
  { classId: 'B', campus: '별관', schedule: '토요반 09시' },
]
const settings = {
  onlineTuition: 10001, offlineTuition: 22003, textbookFee: 550,
  lectureId: '101', lessonId: '202', offlineLectureIds: ['101', '102'], classes,
}
const catalog = { tenantId: '55', lectures: [
  { id: '100', name: '오페론', opened: false, lessons: [{ id: '200', name: '1~4주' }] },
  { id: '101', name: '오페론', opened: true, lessons: [
    { id: '202', name: '1~4주' }, { id: '201', name: '5~8주' }, { id: '203', name: '9~12주' },
  ] },
  { id: '102', name: '정규 과정', opened: true, lessons: [{ id: '204', name: '1~4주' }] },
  { id: '103', name: '파이널', opened: true, lessons: [{ id: '205', name: '1~4주' }] },
] }
const flags = { publicEnabled: true, intakeEnabled: true }
const status = n => err => err instanceof OperonError && err.status === n
const make = (publish, patch = {}, source = catalog) =>
  makeOperon(operonSettings({ ...settings, ...patch }), source, publish)

describe('오페론 상품 설정', () => {
  it('기존 오페론 소개와 대표 사진을 유지하고 상세 사진과 영상은 제외한다', () => {
    assert.equal(operonId, 'operon-2027')
    assert.equal(operon.name, '수리논술 오페론')
    assert.equal(operon.description, '최상위 대학 수리논술 합격을 목표로 하는 최강 프로그램입니다. 18년간의 노하우와 데이터를 바탕으로 설계된 커리큘럼으로 수리논술의 정점을 경험하세요.')
    assert.equal(operon.duration, '주 1회 3시간 정규 수업 | 온라인 VOD · 오프라인 선택')
    assert.deepEqual(operon.keywords, ['적중률 100%', '논술 첨삭', '합격률 90%'])
    assert.ok(!('longDescription' in operon))
    assert.equal(operon.image, '/images/suri.jpg')
    const cover = readFileSync(new URL('../public' + operon.image, import.meta.url))
    assert.equal(createHash('sha256').update(cover).digest('hex'),
      '8b1dfc9389f0ff96fb694fcc2dc46630dc4eef18ca0d0f54a4f46a0c0b7d16bf')
    assert.ok(!('media' in operon))
    assert.ok(!('gallery' in operon))
    assert.ok(!('youtubeUrl' in operon))
  })

  it('판매 월을 받지 않고 필수 금액·현강 반·강의 목록과 중복을 검증한다', () => {
    const [a, b] = classes
    assert.deepEqual(operonSettings({ ...settings, classes: [{ ...a, campus: ' 검수관  ' }, b] }), settings)
    for (const invalid of [
      { month: '2027-03' },
      { textbookFee: 0 }, { textbookFee: 0.5 }, { onlineTuition: '200' }, { offlineTuition: -1 },
      { onlineTuition: 2147483647 }, { offlineTuition: 2147483647 },
      { lectureId: '0' }, { lessonId: '9007199254740992' }, { tenantId: 'other' },
      { offlineLectureIds: [] }, { offlineLectureIds: ['101', '101'] }, { classes: [] },
      { classes: [{ ...a, campus: ' ' }] }, { classes: [{ ...a, schedule: '토\n09시' }] },
      { classes: [{ ...a, classId: 'online' }] }, { classes: [a, { ...b, classId: 'A' }] },
      { classes: [a, { ...a, classId: 'B', schedule: '토요반   09시 ' }] },
    ]) assert.throws(() => operonSettings({ ...settings, ...invalid }), status(400))
  })

  it('강의명이 같아도 온라인은 첫 차시만, 현강은 체크한 정규과정 강의만 연결한다', () => {
    const result = make(false)
    assert.equal(result.productId, operonId)
    assert.ok(!('month' in result))
    assert.equal(result.sections.length, 3)
    assert.deepEqual(result.sections[0], {
      classId: 'online', mode: 'online', enabled: true, tenantId: '55', lectureId: '101', lessonId: '202',
    })
    for (const [index, c] of classes.entries()) {
      assert.deepEqual(result.sections[index + 1], {
        ...c, mode: 'offline', enabled: true, tenantId: '55', lectureIds: ['101', '102'],
      })
    }
    for (const patch of [
      { lectureId: '100', lessonId: '200' }, { lectureId: '102' }, { lessonId: '204' },
      { offlineLectureIds: ['101', '100'] }, { offlineLectureIds: ['999'] },
    ]) assert.throws(() => make(true, patch), status(400))
    for (const change of [{ opened: false }, { lessons: [] },
      { lessons: [{ id: '202', name: '1~4주' }, { id: '202', name: '1~4주' }] }]) {
      const updated = structuredClone(catalog)
      Object.assign(updated.lectures[1], change)
      assert.throws(() => make(true, {}, updated), status(400))
    }
  })

  it('첫 차시 번호가 더 크고 이름이 겹쳐도 대치온 순서를 따르며 순서 변경 시 이전 설정을 거부한다', () => {
    const source = structuredClone(catalog)
    const lessons = source.lectures[1].lessons
    lessons[1].name = lessons[0].name
    assert.equal(make(false, {}, source).sections[0].lessonId, '202')
    assert.throws(() => make(true, {}, source), /차시 이름/)
    for (const published of [false, true]) {
      for (const lessonId of ['201', '203']) {
        assert.throws(() => make(published, { lessonId }, source), status(400))
      }
    }
    lessons.unshift(lessons.splice(1, 1)[0])
    assert.throws(() => make(true, {}, source), status(400))
    assert.equal(make(false, { lessonId: '201' }, source).sections[0].lessonId, '201')
  })

  it('현강 권한 확인 범위를 벗어나는 차시 목록은 공개하지 않는다', () => {
    const source = structuredClone(catalog)
    const offline = source.lectures[2]
    for (const name of ['', '전체 선택', ' 1~4주 ']) {
      offline.lessons = [{ id: '204', name: '1~4주' }, { id: '205', name }]
      assert.throws(() => make(true, {}, source), /차시 이름/)
    }
    offline.lessons = Array.from({ length: 21 }, (_, i) => ({ id: String(500+i), name: '차시 '+i }))
    assert.throws(() => make(true, {}, source), /20차시/)
    offline.lessons.pop()
    assert.ok(make(true, {}, source).webPublished)
  })

  it('오류 강의는 제외하고 정상 항목만 표시하되 식별 불가 행이나 중복 ID는 임의로 해석하지 않는다',async t=>{
    const env={DAECHION_ADMIN_ENABLED:'true', DAECHION_API_KEY:'fixture',DAECHION_TENANT_ID:'55'}
    const rows=[{id:1,name:'A',opened:true,weeklyLectures:[{id:2,name:'첫 차시'}]},
      {id:3,name:'X',opened:false,weeklyLectures:null}]
    const fetcher=async url=>Response.json(url.endsWith('/me')?{tenantId:55,keyId:9,scopes:[]}:rows)
    const warning=t.mock.method(console,'warn',()=>{})
    assert.deepEqual((await getOperonCatalog(env,fetcher)).lectures.map(x=>x.id),['1'])
    assert.deepEqual(warning.mock.calls[0].arguments,['REGULAR_CATALOG_INVALID_LECTURES',1])
    rows[1].id=1
    await assert.rejects(getOperonCatalog(env,fetcher),status(503))
    delete rows[1].id
    await assert.rejects(getOperonCatalog(env,fetcher),status(503))
  })

  it('검수용 조회만 사용해 인증·학원 일치와 강의 번호 중복을 확인한다', async () => {
    const env = { DAECHION_ADMIN_ENABLED: 'true', DAECHION_API_KEY: 'test-only', DAECHION_TENANT_ID: '55' }
    const calls = []
    const upstream = catalog.lectures.map(l => ({
      id: Number(l.id), name: l.name, opened: l.opened,
      weeklyLectures: l.lessons.map(w => ({ id: Number(w.id), name: w.name })),
    }))
    const fetcher = async (url, options) => {
      calls.push({ url, method: options.method, key: new Headers(options.headers).get('X-Api-Key') })
      if (url === 'https://api.daechion.com/v1/me') return Response.json({ tenantId: 55, keyId: 9, scopes: [] })
      if (url === 'https://api.daechion.com/v1/lectures') return Response.json(upstream)
      throw Error('unexpected endpoint')
    }
    for (const invalid of [{ DAECHION_ADMIN_ENABLED: 'false' }, { DAECHION_API_KEY: '' }, { DAECHION_TENANT_ID: '' }])
      await assert.rejects(getOperonCatalog({ ...env, ...invalid }, fetcher), status(503))
    assert.equal(calls.length, 0)
    await assert.rejects(getOperonCatalog({ ...env, DAECHION_TENANT_ID: '56' }, fetcher), status(503))
    assert.equal(calls.length, 1)
    assert.deepEqual(await getOperonCatalog(env, fetcher), catalog)
    assert.deepEqual(calls.map(c => new URL(c.url).pathname), ['/v1/me', '/v1/me', '/v1/lectures'])
    assert.ok(calls.every(c => c.key === env.DAECHION_API_KEY && c.method === 'GET'))
    upstream.push(upstream[1])
    await assert.rejects(getOperonCatalog(env, fetcher), status(503))
  })
})

describe('오페론 저장과 공개 전환', () => {
  const db = new PGlite()
  before(async () => db.exec(readFileSync(new URL('../db/regular/001_initial.sql', import.meta.url), 'utf8')))
  after(async () => db.close())
  beforeEach(async () => db.query('UPDATE regular27.intake SET offer=NULL, roster_imported_at=NULL'))

  it('저장 전에는 미리보기도 닫고 비공개 검수에서는 신청과 내부 식별자 노출을 막는다', async () => {
    const empty = await readOperon(db)
    assert.deepEqual(empty, { current: null, ready: false })
    assert.throws(() => studentOffer(empty, flags, true), status(404))
    const draft = make(false)
    await saveOperon(db, null, draft, false)
    const stored = await readOperon(db)
    assert.deepEqual(stored.current.settings, settings)
    assert.throws(() => studentOffer(stored, flags, false), status(404))
    assert.deepEqual(studentOffer(stored, flags, true), {
      version: draft.revision, onlineTuition: 10001, offlineTuition: 22003,
      textbookFee: 550, accepting: false, preview: true,
      sections: [
        { classId: 'online', mode: 'online', label: '온라인' },
        { classId: 'A', mode: 'offline', label: '검수관 · 토요반 09시' },
        { classId: 'B', mode: 'offline', label: '별관 · 토요반 09시' },
      ],
    })
  })

  it('새 설정·변경된 수강료·첫 차시·현강 범위·학원을 저장 없이 즉시 공개할 수 없다', async () => {
    await assert.rejects(saveOperon(db, null, make(true), true), status(409))
    const draft = make(false)
    await saveOperon(db, null, draft, false)
    const updated = structuredClone(catalog)
    updated.lectures[1].lessons.reverse()
    for (const changed of [
      make(true, { onlineTuition: 12000 }), make(true, { lessonId: '203' }, updated),
      make(true, { offlineLectureIds: ['101'] }), make(true, { textbookFee: 551 }),
      make(true, {}, { ...catalog, tenantId: '56' }), make(false),
    ]) await assert.rejects(saveOperon(db, draft.revision, changed, true), status(409))
    assert.deepEqual((await readOperon(db)).current.offer, draft)
  })

  it('게시·접수·명단 준비를 구별하며 공개 중 수정을 막고 비공개 후 이전 버전을 거부한다', async () => {
    const draft = make(false)
    const live = make(true)
    await saveOperon(db, null, draft, false)
    await saveOperon(db, draft.revision, live, true)
    const beforeRoster = await readOperon(db)
    assert.equal(studentOffer(beforeRoster, flags, false).accepting, false)
    await db.query('UPDATE regular27.intake SET roster_imported_at=now()')
    const ready = await readOperon(db)
    assert.throws(() => studentOffer(ready, { ...flags, publicEnabled: false }, false), status(404))
    assert.equal(studentOffer(ready, { ...flags, intakeEnabled: false }, false).accepting, false)
    assert.equal(studentOffer(ready, flags, true).accepting, false)
    assert.equal(studentOffer(ready, flags, false).accepting, true)
    await assert.rejects(saveOperon(db, live.revision, make(false), false), status(409))
    await assert.rejects(hideOperon(db, draft.revision), status(409))
    await hideOperon(db, live.revision)
    const hidden = await readOperon(db)
    assert.notEqual(hidden.current.offer.revision, live.revision)
    assert.deepEqual(hidden.current.settings, settings)
    assert.throws(() => studentOffer(hidden, flags, false), status(404))
    await assert.rejects(saveOperon(db, live.revision, make(true), true), status(409))
    await assert.rejects(hideOperon(db, live.revision), status(409))
  })

  it('두 관리자가 같은 버전으로 동시에 저장하면 한 명의 변경만 반영한다', async () => {
    const draft = make(false)
    await saveOperon(db, null, draft, false)
    // Hold both writes until both reads have seen the same version, even on single-connection PGlite.
    let writes = 0
    let release
    const waiting = new Promise(resolve => { release = resolve })
    const barrier = { query: async (sql, params) => {
      if (/^\s*UPDATE/i.test(sql)) {
        if (++writes === 2) release()
        await waiting
      }
      return db.query(sql, params)
    } }
    const choices = [make(false, { onlineTuition: 15000 }), make(false, { onlineTuition: 16000 })]
    const results = await Promise.allSettled(choices.map(o => saveOperon(barrier, draft.revision, o, false)))
    assert.equal(writes, 2)
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
    assert.ok(status(409)(results.find(r => r.status === 'rejected').reason))
    assert.deepEqual((await readOperon(db)).current.offer, choices[results.findIndex(r => r.status === 'fulfilled')])
  })

  it('저장된 현강 반별 강의 목록이나 학원 번호가 달라지면 공개 자료를 만들지 않는다', async () => {
    for (const patch of [{ lectureIds: ['101'] }, { tenantId: 'other' }]) {
      const offer = make(true)
      Object.assign(offer.sections[2], patch)
      await db.query('UPDATE regular27.intake SET offer=$1::jsonb', [JSON.stringify(offer)])
      await assert.rejects(readOperon(db), status(409))
    }
  })
})

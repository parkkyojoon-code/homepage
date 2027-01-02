import {after,before,describe,it} from 'node:test'
import assert from 'node:assert/strict'
import {PGlite} from '@electric-sql/pglite'
import {dbName,sheetId,seed,seedForTest} from '../workers/regular/link-check/seed.cjs'

const contact={name:'디스코드 모의검수',studentPhone:'01000000099'}

describe('정규반 문자·디스코드 1인 검수 DB',()=>{
  const db=new PGlite()
  before(()=>db.waitReady)
  after(()=>db.close())

  it('실환경 진입점은 전용 DB와 격리 소켓이 아니면 첫 조회에서 중단한다',async()=>{
    assert.equal(dbName,'regular27_link_check')
    assert.equal(sheetId,'isolated-regular27-sms-check-only')
    await assert.rejects(seed(db,contact),/LINK_CHECK_TARGET/)
    const valid={db:dbName,server:null,client:null,listeners:''}
    for (const override of [{db:'other'},{server:'127.0.0.1'},{client:'127.0.0.1'},{listeners:'*'},{server:undefined}]) {
      const queries=[]
      const wrong={async query(sql){queries.push(sql);return {rows:[{...valid,...override}]}}}
      await assert.rejects(seed(wrong,contact),/LINK_CHECK_TARGET/)
      assert.equal(queries.length,1)
      assert.match(queries[0],/inet_server_addr/)
      await assert.rejects(seedForTest(wrong,contact),/LINK_CHECK_TARGET/)
      assert.equal(queries.length,1)
    }
  })

  it('입력 오류, 다른 스키마, 기존 공개 영역의 테이블이 있으면 쓰지 않는다',async()=>{
    await assert.rejects(seedForTest(db,{...contact,studentPhone:'000'}),/LINK_CHECK_CONTACT/)
    await assert.rejects(seedForTest(db,{...contact,guardianPhone:'01000000098'}),/LINK_CHECK_CONTACT/)
    await db.exec('CREATE SCHEMA other_app')
    await assert.rejects(seedForTest(db,contact),/LINK_CHECK_NOT_EMPTY/)
    await db.exec('DROP SCHEMA other_app; CREATE TABLE public.fixture (id integer); INSERT INTO public.fixture VALUES (17)')
    await assert.rejects(seedForTest(db,contact),/LINK_CHECK_NOT_EMPTY/)
    assert.deepEqual((await db.query('SELECT * FROM public.fixture')).rows,[{id:17}])
    assert.equal((await db.query("SELECT to_regnamespace('regular27') AS n")).rows[0].n,null)
    await db.exec('DROP TABLE public.fixture')
  })

  it('처음 시작하면 학생 등록 전에도 만료 링크를 구분하고 검수 신청은 만들지 않는다',async t=>{
    const db=new PGlite()
    t.after(()=>db.close())
    const {openDiscord,requireRoster}=await import('../.regular-build/lib/regular/discord-store.js')
    await seedForTest(db)
    await requireRoster(db,sheetId)
    await assert.rejects(openDiscord(db,'x'.repeat(43)),{code:'invalid'})
    for (const table of ['students','registrations','bills','discord_links','welcome_messages','discord_reissues'])
      assert.equal((await db.query('SELECT 1 FROM regular27.'+table)).rows.length,0)
    await assert.rejects(seedForTest(db),/LINK_CHECK_NOT_EMPTY/)
  })

  it('한 명만 현장 등록하고 청구서·문자·역할 없이 대기한다. 두 번째 시도는 원래 등록을 보존한다',async()=>{
    await seedForTest(db)
    const scope=await seedForTest(db,contact,true)
    assert.deepEqual(Object.keys(scope).sort(),['registrationId','studentKey'])
    assert.match(scope.registrationId,/^[0-9a-f-]{36}$/)
    assert.equal(scope.studentKey,'R27-990027')
    await assert.rejects(seedForTest(db,{...contact,studentPhone:'01000000098'},true),/LINK_CHECK_NOT_EMPTY/)
    const {rows}=await db.query(`SELECT e.registration_id,e.student_key,e.class_id,e.class_label,
      s.student_phone,r.source,r.paid_amount,i.roster_file FROM regular27.discord_eligible e
      JOIN regular27.students s USING(student_key)
      JOIN regular27.registrations r ON r.id=e.registration_id CROSS JOIN regular27.intake i`)
    assert.deepEqual(rows,[{registration_id:scope.registrationId,student_key:scope.studentKey,
      class_id:'linktest',class_label:'검수 전용 · 디스코드 연결',student_phone:contact.studentPhone,
      source:'onsite',paid_amount:null,roster_file:sheetId}])
    assert.deepEqual((await db.query('SELECT notice_phone,edit_version FROM regular27.registrations')).rows,
      [{notice_phone:null,edit_version:0}])
    for (const table of ['bills','discord_links','discord_sessions','welcome_messages','discord_reissues','admin_edits'])
      assert.equal((await db.query('SELECT 1 FROM regular27.'+table)).rows.length,0)
  })
})

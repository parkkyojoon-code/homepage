import test from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {PGlite} from '@electric-sql/pglite'
import {fixture,target,entry,otherId} from '../.regular-build/tests/regular-fixture.js'
import {install as prepareJanuary} from '../scripts/regular-discord-setup.cjs'
import {install,assertScope} from '../scripts/regular-roster-access.cjs'
import {run} from '../scripts/regular.cjs'

const password=()=>randomBytes(24).toString('hex')
const entries=Array.from({length:7},(_,i)=>({
  studentKey:'R27-00'+(i+1),name:'가상 학생 '+(i+1),studentPhone:'0100000100'+(i+1),guardianPhone:null,
}))
function fresh(t){
  const pg=new PGlite()
  t.after(()=>pg.close())
  return {
    exec:sql=>pg.exec(sql),
    query:async(sql,values)=>values?.length?pg.query(sql,values):(await pg.exec(sql)).at(-1),
  }
}
const exists=async db=>(await db.query("SELECT 1 FROM pg_roles WHERE rolname='regular27_roster'")).rows.length>0

test('1월 명단을 다시 쓰지 않고 명단 전용 권한으로 점검·단건·재개·반복을 실행한다',async t=>{
  const db=fresh(t)
  await prepareJanuary(db,entries,target,password())
  const snapshot=async()=>Promise.all(['intake','students','registrations','roster_jobs'].map(async table=>
    (await db.query('SELECT * FROM regular27.'+table+' ORDER BY 1')).rows))
  const before=await snapshot()
  await install(db,password())
  assert.deepEqual(await snapshot(),before)
  await assert.rejects(install(db,password()),/EXISTING_SCHEMA_OR_ROLE/)

  for(const [id,key,state,phone] of [[entry.id,'R27-008','pending','01000001008'],[otherId,'R27-009','review','01000001009']]){
    await db.query('INSERT INTO regular27.students(student_key,name,student_phone) VALUES ($1,$2,$3)',[key,'가상 현강',phone])
    await db.query(`INSERT INTO regular27.registrations(id,student_key,class_id,class_label,month,mode,source,
      state,tuition,textbook_fee,section,evidence,checked_by,confirmed_at)
      VALUES ($1,$2,'qa','대치 · 토','2027-01','offline','onsite','confirmed',800000,0,'{}',
        '{"kind":"roster","reference":"qa"}','qa','2027-01-11T01:00:00Z')`,[id,key])
    await db.query('INSERT INTO regular27.roster_jobs(registration_id,state) VALUES ($1,$2)',[id,state])
  }
  // SET ROLE alone would retain the administrator as session_user.
  await db.exec('SET SESSION AUTHORIZATION regular27_roster')
  await assertScope(db)
  const f=fixture()
  for(const s of entries){
    f.all.push([s.studentKey,s.name,s.studentPhone,'','2027년 1월','명단 확인'])
    f.month.push([s.studentKey,s.name,'미확인'])
  }
  const env={REGULAR27_SHEET_ID:target.spreadsheetId,REGULAR27_MONTH_GIDS:JSON.stringify({'2027-01':target.monthGid}),
    REGULAR27_SHEETS_ENABLED:'true',REGULAR27_SHEETS_LOOP_ENABLED:'true'}
  const dbName=(await db.query('SELECT current_database() AS name')).rows[0].name
  const deps={withClient:fn=>fn(db),api:f.api}
  const headers={async call(method,path){
    assert.equal(method,'GET')
    if(path.includes('?fields='))return f.api.call(method,path)
    const ranges=new URLSearchParams(path.split('?')[1]).getAll('ranges')
    return {spreadsheetId:target.spreadsheetId,valueRanges:ranges.map((range,i)=>({range,values:[(i?f.month:f.all)[0]]}))}
  }}
  assert.equal((await run(['check',dbName],env,{...deps,api:headers})).roster,'checked')
  assert.deepEqual(await run(['sync-one',dbName],env,deps),{status:'synced'})
  assert.deepEqual(await run(['recheck',dbName,'R27-009'],env,deps),{requeued:1})
  const stop=new AbortController()
  await run(['worker',dbName],env,{...deps,signal:stop.signal,pause:async()=>stop.abort()})
  assert.deepEqual(f.month.slice(8).map(row=>row[0]),['R27-008','R27-009'])
  assert.deepEqual((await db.query('SELECT state FROM regular27.roster_jobs')).rows,[{state:'synced'},{state:'synced'}])

  for(const sql of [
    'SELECT offer FROM regular27.intake','SELECT web_quote FROM regular27.registrations',
    'SELECT evidence FROM regular27.registrations','SELECT bill_id FROM regular27.bills',
    'SELECT token_hash FROM regular27.discord_links','SELECT * FROM regular27.welcome_messages',
    'SELECT * FROM regular27.lms_jobs','SELECT synced_at FROM regular27.roster_jobs',
    'UPDATE regular27.registrations SET paid_amount=1','UPDATE regular27.students SET name=name',
    'UPDATE regular27.roster_jobs SET registration_id=registration_id','DELETE FROM regular27.roster_jobs',
    'INSERT INTO regular27.students DEFAULT VALUES','SET ROLE regular27_discord',
  ])await assert.rejects(db.query(sql),{code:'42501'},sql)
})

test('기존 역할·불완전한 초기 설정·공개 권한이 있으면 설치하지 않는다',async t=>{
  const db=fresh(t)
  await assert.rejects(install(db,'short'),/UNSAFE_SETUP/)
  await assert.rejects(install(db,password()),/SCHEMA_INCOMPLETE/)
  assert.equal(await exists(db),false)
  await prepareJanuary(db,entries,target,password())
  await db.exec('CREATE ROLE regular27_roster NOLOGIN')
  await assert.rejects(install(db,password()),/EXISTING_SCHEMA_OR_ROLE/)
  assert.equal((await db.query("SELECT rolcanlogin FROM pg_roles WHERE rolname='regular27_roster'")).rows[0].rolcanlogin,false)
  await db.exec('DROP ROLE regular27_roster; UPDATE regular27.intake SET roster_imported_at=NULL')
  await assert.rejects(install(db,password()),/SCHEMA_INCOMPLETE/)
  await db.exec('UPDATE regular27.intake SET roster_imported_at=now(); GRANT SELECT ON regular27.bills TO PUBLIC')
  await assert.rejects(install(db,password()),/UNEXPECTED_ACCESS/)
  assert.equal(await exists(db),false)
})

test('열 권한 회수·추가·위임 및 역할 상속 변경을 탐지한다',async t=>{
  const db=fresh(t)
  await prepareJanuary(db,entries,target,password())
  await install(db,password())
  for(const change of [
    'REVOKE SELECT(student_phone) ON regular27.students FROM regular27_roster',
    'REVOKE UPDATE(synced_at) ON regular27.roster_jobs FROM regular27_roster',
    'GRANT SELECT(checked_by) ON regular27.registrations TO regular27_roster',
    'GRANT SELECT(name) ON regular27.students TO regular27_roster WITH GRANT OPTION',
    'GRANT UPDATE(name) ON regular27.students TO regular27_roster',
    'GRANT DELETE ON regular27.roster_jobs TO regular27_roster',
    'GRANT SELECT ON regular27.bills TO PUBLIC',
    'CREATE SEQUENCE regular27.qa_seq; GRANT USAGE ON SEQUENCE regular27.qa_seq TO regular27_roster',
    'CREATE FUNCTION regular27.qa_read() RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1 $$',
    'GRANT regular27_discord TO regular27_roster',
    'ALTER ROLE regular27_roster CREATEDB',
  ]){
    await db.exec('BEGIN; '+change)
    await assert.rejects(assertScope(db),/UNEXPECTED_ACCESS/,change)
    await db.exec('ROLLBACK')
  }
  await assertScope(db)
})

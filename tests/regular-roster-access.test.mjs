import test from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {readFileSync} from 'node:fs'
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

async function migrate(db,command,dbName){
  const name=dbName??(await db.query('SELECT current_database() AS name')).rows[0].name
  return run([command,name],{},{withClient:fn=>fn(db)})
}

test('최초 전체 설치는 관리자 수정 기록까지 준비하고 명단 계정을 임의로 만들지 않는다',async t=>{
  const db=fresh(t)
  await assert.rejects(migrate(db,'migrate','other_database'),/DATABASE_MISMATCH/)
  assert.deepEqual(await migrate(db,'migrate'),{schema:'regular27'})
  assert.equal(await exists(db),false)
  assert.deepEqual((await db.query('SELECT * FROM regular27.admin_edits')).rows,[])
  await db.query('SELECT notice_phone,edit_version FROM regular27.registrations LIMIT 0')
  await db.query('SELECT previous_entry FROM regular27.roster_jobs LIMIT 0')
})

test('006 운영 명단 권한만 확장하며 권한이 다르면 007의 스키마 변경도 취소한다',async t=>{
  const db=fresh(t)
  for(const name of ['001_initial','002_billing','003_lms','004_discord','005_welcome','006_recovery'])
    await db.exec(readFileSync(new URL('../db/regular/'+name+'.sql',import.meta.url),'utf8'))
  await assert.rejects(install(db,password()),/SCHEMA_INCOMPLETE/)
  await db.exec(`UPDATE regular27.intake SET roster_imported_at=now(),roster_file='qa_sheet',master_gid=0,january_gid=42;
    INSERT INTO regular27.students(student_key,name,student_phone) VALUES ('R27-008','검수 학생','01000001008');
    INSERT INTO regular27.registrations(id,student_key,class_id,class_label,month,mode,source,
      state,tuition,textbook_fee,section,evidence,checked_by,confirmed_at)
      VALUES ('${entry.id}','R27-008','qa','대치','2027-01','offline','onsite','confirmed',800000,0,'{}',
        '{"kind":"roster","reference":"qa"}','qa','2027-01-10T01:00:00Z');
    INSERT INTO regular27.roster_jobs(registration_id,state) VALUES ('${entry.id}','pending');
    CREATE ROLE regular27_roster LOGIN NOINHERIT CONNECTION LIMIT 5;
    GRANT USAGE ON SCHEMA regular27 TO regular27_roster;
    GRANT SELECT(singleton,roster_imported_at,roster_file,master_gid,january_gid) ON regular27.intake TO regular27_roster;
    GRANT SELECT(student_key,name,student_phone,guardian_phone) ON regular27.students TO regular27_roster;
    GRANT SELECT(id,student_key,month,class_label,source,mode,paid_amount,tuition,state)
      ON regular27.registrations TO regular27_roster;
    GRANT SELECT(registration_id) ON regular27.lms_jobs TO regular27_roster;
    GRANT SELECT(registration_id,state,next_try,attempts,lease),UPDATE(state,next_try,attempts,lease,synced_at)
      ON regular27.roster_jobs TO regular27_roster;
    GRANT SELECT(web_quote) ON regular27.registrations TO regular27_roster`)
  const oid=async()=>(await db.query("SELECT oid FROM pg_roles WHERE rolname='regular27_roster'")).rows[0].oid
  const initial=await oid()
  await assert.rejects(migrate(db,'migrate-admin-edits'),/UNEXPECTED_ACCESS/)
  assert.equal((await db.query("SELECT to_regclass('regular27.admin_edits') AS edits")).rows[0].edits,null)
  assert.equal((await db.query("SELECT has_column_privilege('regular27_roster','regular27.registrations','paid_on','SELECT') AS readable")).rows[0].readable,false)
  await db.exec('REVOKE SELECT(web_quote) ON regular27.registrations FROM regular27_roster')
  assert.deepEqual(await migrate(db,'migrate-admin-edits'),{schema:'regular27'})
  assert.deepEqual(await migrate(db,'migrate-manual-lms'),{schema:'regular27'})
  assert.deepEqual(await migrate(db,'migrate-external-paid'),{schema:'regular27'})
  assert.equal(await oid(),initial)
  assert.deepEqual((await db.query('SELECT id,edit_version,notice_phone FROM regular27.registrations')).rows,
    [{id:entry.id,edit_version:0,notice_phone:null}])
  await db.exec('SET SESSION AUTHORIZATION regular27_roster')
  await assertScope(db)
  assert.deepEqual((await db.query('SELECT state,previous_entry FROM regular27.roster_jobs')).rows,
    [{state:'pending',previous_entry:null}])
  await db.query('SELECT notice_phone,paid_on FROM regular27.registrations LIMIT 0')
  await db.query('UPDATE regular27.roster_jobs SET previous_entry=NULL WHERE false')
  await assert.rejects(db.query('SELECT web_quote FROM regular27.registrations'),{code:'42501'})
  await assert.rejects(db.query('SELECT evidence FROM regular27.registrations'),{code:'42501'})
  assert.equal((await db.query('SELECT external_paid FROM regular27.registrations')).rows[0].external_paid,false)
  await assert.rejects(db.query('SELECT * FROM regular27.admin_edits'),{code:'42501'})
})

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
  await db.query('SELECT notice_phone,paid_on FROM regular27.registrations LIMIT 0')
  await db.query('UPDATE regular27.roster_jobs SET previous_entry=previous_entry WHERE false')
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
    'SELECT edit_version FROM regular27.registrations','SELECT * FROM regular27.admin_edits',
    'UPDATE regular27.registrations SET notice_phone=NULL','UPDATE regular27.registrations SET paid_on=NULL',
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
    'REVOKE SELECT(notice_phone) ON regular27.registrations FROM regular27_roster',
    'REVOKE SELECT(paid_on) ON regular27.registrations FROM regular27_roster',
    'REVOKE SELECT(previous_entry) ON regular27.roster_jobs FROM regular27_roster',
    'REVOKE UPDATE(previous_entry) ON regular27.roster_jobs FROM regular27_roster',
    'GRANT SELECT ON regular27.admin_edits TO regular27_roster',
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

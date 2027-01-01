import test from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {PGlite} from '@electric-sql/pglite'
import {install} from '../scripts/regular-discord-setup.cjs'
import {runNextDiscord} from '../.regular-build/lib/regular/discord-worker.js'
import {requireRoster} from '../.regular-build/lib/regular/discord-store.js'

const role='regular27_discord'
const target={spreadsheetId:'fixture-regular27-roster',masterGid:0,monthGid:42}
const entries=Array.from({length:7},(_,i)=>({
  studentKey:'R27-00'+(i+1),name:'가상 학생 '+(i+1),studentPhone:'0100000100'+(i+1),guardianPhone:null,
}))
const password=()=>randomBytes(24).toString('hex')
const fresh=t=>{
  const db=new PGlite()
  t.after(()=>db.close())
  // node-postgres uses simple queries for unbound migration batches. PGlite
  // exposes that protocol as exec(), while query() always prepares one command.
  return {
    exec:sql=>db.exec(sql),
    query:async(sql,values)=>values?.length?db.query(sql,values):(await db.exec(sql)).at(-1),
  }
}
const existing=async db=>(await db.query(`SELECT
  EXISTS (SELECT FROM pg_namespace WHERE nspname='regular27') AS schema,
  EXISTS (SELECT FROM pg_roles WHERE rolname=$1) AS role`,[role])).rows[0]

test('최초 설치는 1월 대조용 7명만 보존하고 재실행 시 기존 학생과 명단 설정을 바꾸지 않는다',async t=>{
  const db=fresh(t)
  const students=async()=>(await db.query(`SELECT student_key AS "studentKey",name,student_phone AS "studentPhone",
    guardian_phone AS "guardianPhone",preexisting FROM regular27.students ORDER BY student_key`)).rows
  const intake=async()=>(await db.query(`SELECT roster_file,master_gid,january_gid,roster_imported_at,next_number,offer
    FROM regular27.intake`)).rows
  assert.deepEqual(await install(db,entries,target,password()),{imported:7,missingStudentPhone:0})
  assert.deepEqual(await existing(db),{schema:true,role:true})
  const expected=entries.map(entry=>({...entry,preexisting:true}))
  assert.deepEqual(await students(),expected)
  const initial=await intake()
  assert.ok(initial[0].roster_imported_at)
  assert.deepEqual(initial,[{roster_file:target.spreadsheetId,master_gid:0,january_gid:42,
    roster_imported_at:initial[0].roster_imported_at,next_number:8,offer:null}])
  for(const table of ['registrations','bills','roster_jobs','lms_jobs','discord_links','welcome_messages','discord_reissues','admin_edits']) {
    assert.deepEqual((await db.query('SELECT 1 FROM regular27.'+table)).rows,[],table)
  }
  await assert.rejects(install(db,entries.map(e=>({...e,name:'다른 '+e.name})),{...target,monthGid:43},password()),/EXISTING/)
  assert.deepEqual(await students(),expected)
  assert.deepEqual(await intake(),initial)
})

test('마지막 학생의 번호가 중복되면 최초 설치 전체를 취소하고 올바른 명단으로 다시 시작할 수 있다',async t=>{
  const db=fresh(t)
  const duplicate=structuredClone(entries)
  duplicate[6].studentPhone=duplicate[0].studentPhone
  await assert.rejects(install(db,duplicate,target,password()),{code:'23505'})
  assert.deepEqual(await existing(db),{schema:false,role:false})
  await install(db,entries,target,password())
  assert.deepEqual(await existing(db),{schema:true,role:true})
})

test('기존 역할만 있는 경우에도 권한을 덮어쓰거나 스키마를 추가하지 않는다',async t=>{
  const db=fresh(t)
  await db.exec('CREATE ROLE regular27_discord NOLOGIN')
  await assert.rejects(install(db,entries,target,password()),/EXISTING/)
  assert.deepEqual(await existing(db),{schema:false,role:true})
  assert.deepEqual((await db.query('SELECT rolcanlogin FROM pg_roles WHERE rolname=$1',[role])).rows,
    [{rolcanlogin:false}])
})

test('별도 테이블이 PUBLIC으로 열리면 역할까지 생성한 뒤에도 설치 전체를 취소한다',async t=>{
  const db=fresh(t)
  await db.exec(`CREATE TABLE public.other_app(id integer);
    INSERT INTO public.other_app VALUES(17);
    GRANT SELECT ON public.other_app TO PUBLIC`)
  await assert.rejects(install(db,entries,target,password()),/UNEXPECTED_ACCESS/)
  assert.deepEqual(await existing(db),{schema:false,role:false})
  assert.deepEqual((await db.query('SELECT * FROM public.other_app')).rows,[{id:17}])
})

test('설치된 작업자는 빈 큐를 점검하되 학생·결제·세션·초대 코드와 연결 토큰을 조회할 수 없다',async t=>{
  const db=fresh(t)
  await install(db,entries,target,password())
  const {rows}=await db.query(`SELECT rolcanlogin,rolinherit,rolconnlimit,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls
    FROM pg_roles WHERE rolname=$1`,[role])
  assert.deepEqual(rows,[{rolcanlogin:true,rolinherit:false,rolconnlimit:5,rolsuper:false,rolcreatedb:false,rolcreaterole:false,
    rolreplication:false,rolbypassrls:false}])
  await db.exec('SET ROLE regular27_discord')
  await requireRoster(db,target.spreadsheetId)
  const id=n=>'10000000000000000'+n
  const config={guildId:id(1),botId:id(2),entryChannelId:id(3),categoryId:id(4),coachRoleId:id(5),
    ascenderRoleId:id(6),protectedUserIds:[id(7)],classes:{online:{label:'온라인',roleId:id(8)}}}
  assert.equal(await runNextDiscord(db,config,()=>assert.fail('unexpected job'),{from:'2027-01-01T00:00:00Z'}),'empty')
  const {rows:[permissions]}=await db.query(`SELECT
    has_schema_privilege('regular27','CREATE') AS can_create,
    has_table_privilege('regular27.discord_links','UPDATE') AS full_update,
    has_column_privilege('regular27.discord_links','room_id','UPDATE') AS room_write,
    has_column_privilege('regular27.discord_links','invite_code','UPDATE') AS invite_write,
    has_column_privilege('regular27.discord_links','discord_id','UPDATE') AS bind_user`)
  assert.deepEqual(permissions,{can_create:false,full_update:false,room_write:true,invite_write:true,bind_user:false})
  for(const [table,columns] of Object.entries({
    students:['name','student_phone','guardian_phone'],bills:['bill_id'],registrations:['web_quote','evidence','notice_phone','edit_version','paid_on'],
    roster_jobs:['previous_entry'],
    discord_links:['token_hash','invite_code'],discord_sessions:['session_hash'],discord_reissues:['token_hash'],
    welcome_messages:['message_id'],card_checks:['status'],
  })) {
    for(const column of columns) {
      await assert.rejects(db.query('SELECT '+column+' FROM regular27.'+table+' LIMIT 0'),{code:'42501'},table+'.'+column)
    }
  }
  await assert.rejects(db.query('SELECT * FROM regular27.admin_edits LIMIT 0'),{code:'42501'})
})

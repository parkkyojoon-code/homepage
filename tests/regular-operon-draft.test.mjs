import test from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes,randomUUID} from 'node:crypto'
import {PGlite} from '@electric-sql/pglite'
import pg from 'pg'
import {execute,install} from '../scripts/regular-discord-setup.cjs'
import {readDraft,saveInitialDraft} from '../scripts/regular-operon-draft.cjs'
import {discordSettings} from '../.regular-build/lib/regular/discord-worker.js'
import {adminBoard,previewWeb,registerWeb} from '../.regular-build/lib/regular/ledger.js'
import {readOperon,studentOffer} from '../.regular-build/lib/regular/operon.js'

const target={spreadsheetId:'fixture-regular27-roster',masterGid:0,monthGid:42}
const entries=Array.from({length:7},(_,i)=>({
  studentKey:'R27-00'+(i+1),name:'가상 학생 '+(i+1),studentPhone:'0100000100'+(i+1),guardianPhone:null,
}))
const campuses=['대치','송도','부산']
const input={
  settings:{onlineTuition:400000,offlineTuition:800000,textbookFee:39000,
    lectureId:'101',lessonId:'211',offlineLectureIds:['101'],
    classes:campuses.map((campus,i)=>({classId:'class-'+i,campus,schedule:'미정 · 미정'}))},
  catalog:{tenantId:'fixture-academy',lectures:[{id:'101',name:'검수 정규반',opened:true,
    lessons:[{id:'211',name:'1~4주'},{id:'212',name:'5~8주'}]}]},
}
const id=n=>'1000000000000000'+String(n).padStart(2,'0')
const config=discordSettings({
  guildId:id(1),botId:id(2),entryChannelId:id(3),categoryId:id(4),coachRoleId:id(5),
  ascenderRoleId:id(6),protectedUserIds:[id(7)],classes:{
    online:{label:'온라인',roleId:id(8),categoryId:id(4)},
    daechi:{label:'대치',match:'campus',roleId:id(9),categoryId:id(13)},
    songdo:{label:'송도',match:'campus',roleId:id(10),categoryId:id(14)},
    busan:{label:'부산',match:'campus',roleId:id(11),categoryId:id(15)},
  },
})

test('최초 설정 자료는 지정한 명단 파일과 30분 이내의 유효기간만 허용한다',()=>{
  const now=Date.now()
  const valid={...input,file:target.spreadsheetId,until:now+600000}
  const read=patch=>readDraft(JSON.stringify({...valid,...patch}),target.spreadsheetId)
  assert.deepEqual(read({}),valid)
  for(const patch of [{until:now},{until:now-1},{until:now+3600000},{file:'other-file'}])
    assert.throws(()=>read(patch),/DRAFT_EXPIRED/)
})

test('초안 설치와 봇·기존 명단 가져오기 동시 설정은 DB 접속 전에 거절한다',async t=>{
  const connect=t.mock.method(pg.Client.prototype,'connect',async()=>assert.fail('unexpected database connection'))
  const env={RAILWAY_PROJECT_NAME:'pkjmath 홈페이지',RAILWAY_ENVIRONMENT_NAME:'production',
    RAILWAY_SERVICE_NAME:'regular27-discord',REGULAR27_DATABASE_NAME:'fixture',REGULAR27_SHEET_ID:target.spreadsheetId,
    DAECHION_DATABASE_URL:'postgresql://regular27_discord@fixture.railway.internal/fixture',
    REGULAR27_SETUP_DATABASE_URL:'postgresql://fixture_admin@fixture.railway.internal/fixture',
    REGULAR27_INITIAL_DRAFT:JSON.stringify({...input,file:target.spreadsheetId,until:Date.now()+600000}),
    REGULAR27_DISCORD_CONFIG:JSON.stringify(config)}
  for(const patch of [{REGULAR27_DISCORD_BOT_TOKEN:'fixture'},{REGULAR27_SEED_READ:'fixture'},
    {REGULAR27_SETUP_DATABASE_URL:''},{REGULAR27_DISCORD_CONFIG:''}])
    await assert.rejects(execute({...env,...patch}),/UNSAFE_SETUP/)
  assert.equal(connect.mock.callCount(),0)
})

async function fresh(t) {
  const pg=new PGlite()
  t.after(()=>pg.close())
  // Unbound migration batches use the simple protocol, as in node-postgres.
  const db={query:async(sql,values)=>values?.length?pg.query(sql,values):(await pg.exec(sql)).at(-1)}
  await install(db,entries,target,randomBytes(24).toString('hex'))
  return db
}

async function untouched(db) {
  const {rows}=await db.query(`SELECT student_key AS "studentKey",name,student_phone AS "studentPhone",
    guardian_phone AS "guardianPhone",preexisting FROM regular27.students ORDER BY student_key`)
  assert.deepEqual(rows,entries.map(entry=>({...entry,preexisting:true})))
  assert.equal((await db.query('SELECT next_number FROM regular27.intake')).rows[0].next_number,8)
  for(const table of ['registrations','requests','bills','roster_jobs','lms_jobs','discord_links','welcome_messages'])
    assert.deepEqual((await db.query('SELECT 1 FROM regular27.'+table)).rows,[],table)
}

test('첫 비공개 오페론은 온라인 첫 차시와 현강 3개 캠퍼스를 미리보기로만 제공하고 기존 설정은 보존한다',async t=>{
  const db=await fresh(t)
  const result=await saveInitialDraft(db,input,config,target.spreadsheetId)
  assert.equal(result.scope,'regular27-draft')
  const stored=await readOperon(db)
  const {offer,settings}=stored.current
  assert.deepEqual(settings,input.settings)
  assert.equal(offer.productId,'operon-2027')
  assert.equal(offer.webPublished,false)
  assert.equal(offer.sections[0].lessonId,'211')
  assert.deepEqual(offer.sections.slice(1).map(s=>s.lectureIds),[['101'],['101'],['101']])
  const flags={publicEnabled:true,intakeEnabled:true}
  assert.throws(()=>studentOffer(stored,flags,false),{status:404})
  const preview=studentOffer(stored,flags,true)
  assert.equal(preview.accepting,false)
  assert.deepEqual(preview.sections.map(s=>s.label),['온라인',...campuses.map(c=>c+' · 미정 · 미정')])
  assert.deepEqual((await adminBoard(db)).classes,[])
  for(const {classId,mode} of preview.sections) {
    const request={classId,student:{name:'검수 신규',studentPhone:'01000003001'}}
    const quote=await previewWeb(db,request)
    assert.equal(quote.total,mode==='online'?439000:839000)
    await assert.rejects(registerWeb(db,randomUUID(),request,quote.snapshot,
      {productId:offer.productId,version:offer.revision,agreed:true}),{code:'OFFER_CHANGED'})
  }
  const replacement=structuredClone(input)
  replacement.settings.onlineTuition+=10000
  await assert.rejects(saveInitialDraft(db,replacement,config,target.spreadsheetId),/DRAFT_NOT_EMPTY_OR_NOT_READY/)
  assert.deepEqual(await readOperon(db),stored)
  await untouched(db)
})

test('첫 차시가 달라지거나 캠퍼스 역할 또는 명단 파일이 맞지 않으면 비공개 초안도 저장하지 않는다',async t=>{
  const db=await fresh(t)
  const moved=structuredClone(input)
  moved.catalog.lectures[0].lessons.reverse()
  const missing=structuredClone(config)
  delete missing.classes.busan
  for(const [draft,roles,file,reason] of [
    [moved,config,target.spreadsheetId,/첫 차시/],
    [input,missing,target.spreadsheetId,/DRAFT_MAPPING/],
    [input,config,'fixture-regular27-other-roster',/DRAFT_NOT_EMPTY_OR_NOT_READY/],
  ]) {
    await assert.rejects(saveInitialDraft(db,draft,roles,file),reason)
    assert.equal((await readOperon(db)).current,null)
    await untouched(db)
  }
})

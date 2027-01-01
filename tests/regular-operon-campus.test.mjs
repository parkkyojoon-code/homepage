import test from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {PGlite} from '@electric-sql/pglite'
import {install} from '../scripts/regular-discord-setup.cjs'
import {saveInitialDraft,addDraftCampus,readDraft} from '../scripts/regular-operon-draft.cjs'
import {discordClassKey,discordSettings} from '../.regular-build/lib/regular/discord-worker.js'
import {makeOperon,readOperon,saveOperon,studentOffer} from '../.regular-build/lib/regular/operon.js'

const file='fixture-regular27-roster'
const entries=Array.from({length:7},(_,i)=>({
  studentKey:'R27-00'+(i+1),name:'가상 학생 '+(i+1),studentPhone:'0100000100'+(i+1),guardianPhone:null,
}))
const schedule='미정 · 미정'
const settings={
  onlineTuition:400000,offlineTuition:800000,textbookFee:39000,
  lectureId:'101',lessonId:'211',offlineLectureIds:['101'],
  classes:['대치','송도','부산'].map((campus,i)=>({classId:'class-'+i,campus,schedule})),
}
const catalog={tenantId:'fixture-academy',lectures:[{id:'101',name:'검수 정규반',opened:true,
  lessons:[{id:'211',name:'1~4주'},{id:'212',name:'5~8주'}]}]}
const campus={classId:'class-ilsan',campus:'일산',schedule}
const input={settings,catalog,campus}
const id=n=>'1000000000000000'+String(n).padStart(2,'0')
const original=discordSettings({
  guildId:id(1),botId:id(2),entryChannelId:id(3),categoryId:id(4),coachRoleId:id(5),
  ascenderRoleId:id(6),protectedUserIds:[id(7)],classes:{
    online:{label:'온라인',roleId:id(8),categoryId:id(4)},
    daechi:{label:'대치',match:'campus',roleId:id(9),categoryId:id(13)},
    songdo:{label:'송도',match:'campus',roleId:id(10),categoryId:id(14)},
    busan:{label:'부산',match:'campus',roleId:id(11),categoryId:id(15)},
  },
})
const config=discordSettings({...original,classes:{...original.classes,ilsan:{label:'일산',match:'campus',roleId:id(12),categoryId:id(16)}}})

async function draft(t) {
  const pg=new PGlite()
  t.after(()=>pg.close())
  const db={query:async(sql,values)=>values?.length?pg.query(sql,values):(await pg.exec(sql)).at(-1)}
  await install(db,entries,{spreadsheetId:file,masterGid:0,monthGid:42},randomBytes(24).toString('hex'))
  await saveInitialDraft(db,{settings,catalog},original,file)
  return db
}

async function checkRoster(db) {
  const {rows}=await db.query(`SELECT student_key AS "studentKey",name,student_phone AS "studentPhone",
    guardian_phone AS "guardianPhone",preexisting FROM regular27.students ORDER BY student_key`)
  assert.deepEqual(rows,entries.map(entry=>({...entry,preexisting:true})))
  assert.equal((await db.query('SELECT next_number FROM regular27.intake')).rows[0].next_number,8)
  for(const table of ['registrations','requests','bills','roster_jobs','lms_jobs','discord_links','welcome_messages'])
    assert.deepEqual((await db.query('SELECT 1 FROM regular27.'+table)).rows,[],table)
}

test('반 추가 지시와 추가할 반은 함께 지정해야 한다',()=>{
  const raw={...input,file,action:'add-campus',until:Date.now()+600000}
  const read=patch=>readDraft(JSON.stringify({...raw,...patch}),file)
  assert.deepEqual(read({}),raw)
  for(const patch of [{action:undefined},{action:'other'},{campus:undefined}])
    assert.throws(()=>read(patch),/INVALID_DRAFT/)
})

test('비공개 오페론의 기존 반과 금액·강의 연결을 유지하고 마지막에 일산 현강만 추가한다',async t=>{
  const db=await draft(t)
  const {current:before}=await readOperon(db)
  const result=await addDraftCampus(db,input,config,file)
  assert.equal(result.scope,'regular27-campus')
  const stored=await readOperon(db)
  const {offer}=stored.current
  assert.notEqual(offer.revision,before.offer.revision)
  assert.deepEqual(offer,{...before.offer,revision:offer.revision,sections:[
    ...before.offer.sections,{...before.offer.sections[1],...campus},
  ]})
  assert.equal(offer.webPublished,false)
  const flags={publicEnabled:true,intakeEnabled:true}
  assert.throws(()=>studentOffer(stored,flags,false),{status:404})
  const preview=studentOffer(stored,flags,true)
  assert.equal(preview.accepting,false)
  const last=preview.sections.at(-1)
  assert.equal(last.label,'일산 · 미정 · 미정')
  assert.equal(discordClassKey(config,offer.sections.at(-1),last.classId,last.label),'ilsan')
  await assert.rejects(addDraftCampus(db,input,config,file),/DRAFT_MISMATCH/)
  assert.deepEqual(await readOperon(db),stored)
  await checkRoster(db)
})

test('원본 값·명단·역할 불일치, 중복 반 또는 공개 상태에서는 오페론을 변경하지 않는다',async t=>{
  const db=await draft(t)
  const stored=await readOperon(db)
  for(const [patch,roles,roster,reason] of [
    [{settings:{...settings,offlineTuition:810000}},config,file,/DRAFT_MISMATCH/],
    [{settings:{...settings,classes:[...settings.classes].reverse()}},config,file,/DRAFT_MISMATCH/],
    [{catalog:{...catalog,tenantId:'other-tenant'}},config,file,/DRAFT_MISMATCH/],
    [{},config,'other-roster',/DRAFT_NOT_EMPTY_OR_NOT_READY/],
    [{},original,file,/DRAFT_MAPPING/],
    [{campus:{...campus,classId:settings.classes[0].classId}},config,file,/중복/],
    [{campus:{...campus,campus:'대치'}},config,file,/중복/],
    [{campus:{...campus,campus:'대치',schedule:'토요일 오후'}},config,file,/DRAFT_CAMPUS_EXISTS/],
  ]) {
    await assert.rejects(addDraftCampus(db,{...input,...patch},roles,roster),reason)
    assert.deepEqual(await readOperon(db),stored)
  }
  await saveOperon(db,stored.current.offer.revision,makeOperon(settings,catalog,true),true)
  const published=await readOperon(db)
  assert.equal(published.current.offer.webPublished,true)
  await assert.rejects(addDraftCampus(db,input,config,file),/DRAFT_MISMATCH/)
  assert.deepEqual(await readOperon(db),published)
  await checkRoster(db)
})

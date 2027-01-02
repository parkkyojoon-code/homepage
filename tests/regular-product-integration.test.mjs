import {after,before,describe,it} from 'node:test'
import {randomUUID} from 'node:crypto'
import {readFileSync} from 'node:fs'
import assert from 'node:assert/strict'
import {PGlite} from '@electric-sql/pglite'
import {makeOperon} from '../.regular-build/lib/regular/operon.js'
import {operonAdmin,operonStudent,regularProducts} from '../.regular-build/lib/regular/operon-http.js'
import {adminClasses,confirmOnsite} from '../.regular-build/lib/regular/ledger.js'
import {syncCards} from '../.regular-build/lib/regular/cards.js'
import {run as discordRun} from '../scripts/regular-discord.cjs'
import {run as migrate} from '../scripts/regular.cjs'

const origin='https://catalog.example.org'
const db=new PGlite()
const a='p1-'+randomUUID(), b='p1-'+randomUUID()
const catalog={tenantId:'fixture',lectures:[{id:'101',name:'동명이 강의',opened:true,lessons:[{id:'90',name:'1주'}]}]}
const base={onlineTuition:400000,offlineTuition:800000,textbookFee:39000,lectureId:'101',lessonId:'90',offlineLectureIds:['101'],
  classes:[{classId:'sat',campus:'대치',schedule:'토요일'}]}
const draft=(name,onlineTuition)=>({...base,onlineTuition,details:{name,duration:'',image:'/images/suri.jpg',description:'',keywords:[]}})
const original=makeOperon(base,catalog,false)
const sql=name=>readFileSync(new URL('../db/'+name+'.sql',import.meta.url),'utf8')
const ports={enabled:true,publicEnabled:true,intakeEnabled:true,authed:async()=>true,origin,run:f=>f(db),
  catalog:async()=>catalog,discordCheck:async(revision,productId)=>{
    const uid=n=>'12345678901234567'+n
    const config={guildId:uid(1),botId:uid(2),entryChannelId:uid(3),categoryId:uid(4),coachRoleId:uid(5),
      ascenderRoleId:uid(6),protectedUserIds:[uid(7)],classes:{
        online:{label:'온라인',roleId:uid(8),categoryId:uid(4)},dc:{label:'대치',match:'campus',roleId:uid(9),categoryId:uid(10)}}}
    const name=(await db.query('SELECT current_database() AS n')).rows[0].n
    await db.exec('SET ROLE regular27_discord')
    try{
      return await discordRun(['readiness',name],{REGULAR27_DISCORD_CONFIG:JSON.stringify(config),
        REGULAR27_DISCORD_BOT_TOKEN:'fixture',REGULAR27_DATABASE_NAME:name,REGULAR27_SHEET_ID:'fixture-sheet'},
      {revision,productId,withClient:fn=>fn(db),makeProvider:()=>({inspectServer:async ids=>({
        serverRemaining:20,categories:ids.map(categoryId=>({categoryId,remaining:15}))})})})
    }finally{await db.exec('RESET ROLE')}
  }}
async function invoke(admin,product,method='GET',body,code=200,key=randomUUID(),preview=false) {
  const url=new URL('/api/'+(admin?'admin/':'')+'regular/operon',origin)
  if(product)url.searchParams.set('productId',product)
  if(preview)url.searchParams.set('preview','1')
  const req=new Request(url,{method,headers:{origin,'Content-Type':'application/json','Idempotency-Key':key},body:JSON.stringify(body)})
  const r=await (admin?operonAdmin:operonStudent)(req,ports)
  const result=await r.json()
  assert.equal(r.status,code,result.error)
  return result
}
const list=async admin=>(await (await regularProducts(ports,admin)).json()).products
const put=(id,settings,version=null,published=false,status=200)=>invoke(true,id,'PUT',{settings,version,published},status)

describe('정규반 다중 상품 배포 호환성',()=>{
  before(async()=>{
    for(const migration of ['001_initial','002_billing','003_lms','004_discord','005_welcome','006_recovery',
      '007_admin_edits','008_manual_lms','009_external_paid'])await db.exec(sql('regular/'+migration))
    await db.query("UPDATE regular27.intake SET offer=$1,roster_imported_at=now(),roster_file='fixture-sheet'",[JSON.stringify(original)])
    const name=(await db.query('SELECT current_database() AS n')).rows[0].n
    const upgrade=()=>migrate(['migrate-products',name],{},{withClient:fn=>fn({
      query:q=>q.includes(';')?db.exec(q):db.query(q)
    })})
    await assert.rejects(upgrade(),{code:'42704'})
    assert.equal((await db.query("SELECT to_regclass('regular27.products') AS t")).rows[0].t,null)
    await db.exec(`CREATE ROLE regular27_discord;CREATE ROLE regular27_cards;CREATE ROLE regular27_notices;
      GRANT USAGE ON SCHEMA regular27 TO regular27_discord,regular27_cards;
      GRANT SELECT(singleton,offer,roster_file,roster_imported_at) ON regular27.intake TO regular27_discord,regular27_cards;
      GRANT UPDATE(singleton) ON regular27.intake TO regular27_cards;
      GRANT SELECT(registration_id,status,shipping) ON regular27.card_board TO regular27_cards;
      GRANT SELECT(id,student_key,class_id,class_label,mode),UPDATE(external_paid) ON regular27.registrations TO regular27_cards;
      GRANT SELECT(student_key,name,student_phone,guardian_phone),UPDATE(student_key) ON regular27.students TO regular27_cards;
      GRANT ALL ON regular27.card_checks,regular27.card_sync TO regular27_cards;`)
    await upgrade()
  })
  after(()=>db.close())
  it('원본은 불변이고 추가 상품끼리 버전, 진열, 미리보기, 신청을 공유하지 않는다',async()=>{
    assert.equal((await list(true)).length,1)
    assert.deepEqual(await list(false),[])
    const first=draft('추가 정규반 A',270000),second=draft('추가 정규반 B',310000)
    const one=await put(a,first),two=await put(b,second)
    await put(a,second,null,false,409)
    await put(a,second,two.version,false,409)
    await invoke(false,a,'GET',undefined,404)
    assert.equal((await invoke(false,a,'GET',undefined,200,undefined,true)).offer.accepting,false)
    assert.equal((await regularProducts({...ports,authed:async()=>false},true)).status,401)
    const live=await put(a,first,one.version,true)
    assert.deepEqual((await list(false)).map(i=>i.productId),[a])
    assert.equal((await list(true)).length,3)
    const twoLive=await put(b,second,two.version,true)
    const student={name:'모의학생',studentPhone:'01000008901'}
    const quote={action:'quote',student,classId:'online',version:live.version}
    const out=await invoke(false,a,'POST',quote)
    assert.equal(out.quote.total,309000)
    await invoke(false,b,'POST',quote,409)
    const submit={...quote,action:'register',snapshot:out.quote.snapshot,agreed:true}
    const key=randomUUID()
    await invoke(false,a,'POST',submit,201,key)
    await invoke(false,b,'POST',submit,409,key)
    const secondQuote=await invoke(false,b,'POST',{...quote,version:twoLive.version})
    await invoke(false,b,'POST',{...submit,version:twoLive.version,snapshot:secondQuote.quote.snapshot},409)
    assert.equal((await db.query('SELECT * FROM regular27.registrations')).rows.length,1)
    await invoke(true,a,'PATCH',{version:live.version})
    await invoke(false,a,'POST',submit,200,key)
    assert.deepEqual((await list(false)).map(i=>i.productId),[b])
    const classes=await adminClasses(db)
    const course=classes.classes.find(c=>c.label==='추가 정규반 B · 대치 · 토요일')
    assert.ok(course)
    await confirmOnsite(db,randomUUID(),{student:{name:'현강학생',studentPhone:'01000008902'},
      classId:course.classId,checkedBy:'검수',evidence:{kind:'external',reference:'수납 확인'}})
    await db.exec('SET ROLE regular27_cards')
    try{
      assert.equal(await syncCards(db,'fixture-sheet',async(students,sections)=>{
        assert.equal(students.length,1)
        assert.equal(students[0].productId,b)
        assert.equal(students[0].classLabel,'대치 · 토요일')
        assert.ok(sections.some(s=>s.productId===b))
        return new Map([[students[0].studentKey,{status:'missing',shipping:'pickup',reason:null}]])
      }),'checked')
    }finally{await db.exec('RESET ROLE')}
    assert.deepEqual((await db.query('SELECT offer FROM regular27.intake')).rows[0].offer,original)
    await invoke(true,'p1-invalid','GET',undefined,404)
  })
})

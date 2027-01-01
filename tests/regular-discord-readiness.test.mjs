import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {Server} from 'node:http'
import {makeOperon} from '../.regular-build/lib/regular/operon.js'
import {run,createReadinessServer} from '../scripts/regular-discord.cjs'

const id=n=>'1000000000000000'+String(n).padStart(2,'0')
const config={
  guildId:id(1),botId:id(2),categoryId:id(3),entryChannelId:id(4),coachRoleId:id(5),
  ascenderRoleId:id(6),protectedUserIds:[id(7)],classes:{
    online:{label:'온라인',roleId:id(8),categoryId:id(3),fallbackCategoryIds:[id(11)]},
    main:{label:'검수관',match:'campus',roleId:id(9),categoryId:id(10)},
  },
}
const env={REGULAR27_DATABASE_NAME:'fixture',REGULAR27_SHEET_ID:'fixture-roster',
  REGULAR27_DISCORD_CONFIG:JSON.stringify(config),REGULAR27_DISCORD_BOT_TOKEN:'fake-token'}
const offer=makeOperon({
  onlineTuition:10000,offlineTuition:20000,textbookFee:1000,
  lectureId:'10',lessonId:'20',offlineLectureIds:['10'],
  classes:[{classId:'sat',campus:'검수관',schedule:'토요일'},{classId:'sun',campus:'검수관',schedule:'일요일'},
    {classId:'new',campus:'추가관',schedule:'일요일'},{classId:'disabled',campus:'폐강',schedule:'주말'}],
},{tenantId:'fixture',lectures:[{id:'10',name:'정규반',opened:true,lessons:[{id:'20',name:'1~4주'}]}]},false)
offer.sections.at(-1).enabled=false
const {revision}=offer
const report={revision,classes:[{classId:'online',remaining:5},{classId:'sat',remaining:0},
  {classId:'sun',remaining:0},{classId:'new',remaining:null}]}

function fixture() {
  const s={offer:structuredClone(offer),dbName:'fixture',roster:true,reads:0,claimed:0,
    inventory:{serverRemaining:5,categories:[{categoryId:id(10),remaining:0},
      {categoryId:id(11),remaining:9},{categoryId:id(3),remaining:1}]}}
  const db={async query(sql,values){
    if (sql.includes('current_database()')) return {rows:[{name:s.dbName}]}
    if (sql.includes('roster_imported_at')) {
      assert.deepEqual(values,['fixture-roster'])
      return {rows:s.roster?[{}]:[]}
    }
    if (sql.startsWith('SELECT offer FROM regular27.intake')) return {rows:[{offer:s.offer}]}
    if (sql.startsWith('SELECT ')&&sql.endsWith(' LIMIT 0')) return {rows:[]}
    if (sql.includes('UPDATE regular27.discord_links')) {s.claimed++;return {rows:[]}}
    assert.fail('unexpected database operation')
  }}
  s.deps={revision,withClient:fn=>fn(db),makeProvider:()=>({
    async inspectServer(ids) {
      s.reads++
      assert.deepEqual(ids,[id(3),id(11),id(10)])
      return s.inventory
    },
  })}
  s.check=()=>run(['readiness','fixture'],env,s.deps)
  return s
}

test('현재 비공개 반만 점검하고 공용 자리·온라인 예비·서버 한도·만석과 미연결을 구별한다',async()=>{
  const s=fixture()
  assert.deepEqual(await s.check(),report)
  s.inventory.serverRemaining=100
  s.inventory.categories[0].remaining=3
  assert.deepEqual((await s.check()).classes.map(c=>c.remaining),[10,3,3,null])
  s.inventory.serverRemaining=0
  assert.deepEqual((await s.check()).classes.map(c=>c.remaining),[0,0,0,null])
  assert.equal(s.reads,3)
  assert.equal(s.claimed,0)
})

test('DB·명단·버전·상품·연도·공개 상태를 먼저 확인하고 잘못된 용량 응답을 거절한다',async()=>{
  const s=fixture()
  s.dbName='other'
  await assert.rejects(s.check(),/DATABASE_MISMATCH/)
  s.dbName='fixture'
  s.roster=false
  await assert.rejects(s.check(),{code:'disabled'})
  s.roster=true
  for(const patch of [{revision:randomUUID()},{year:2026},{webPublished:true},{webPublished:undefined},{productId:'other'}]){
    s.offer={...offer,...patch}
    await assert.rejects(s.check(),/DRAFT_CHANGED/)
  }
  s.offer=null
  await assert.rejects(s.check(),/DRAFT_CHANGED/)
  s.offer=offer
  await assert.rejects(run(['readiness','fixture'],env,{...s.deps,revision:'bad'}),/INVALID_COMMAND/)
  assert.equal(s.reads,0)
  const {categories}=s.inventory
  for(const patch of [{serverRemaining:-1},{serverRemaining:501},{categories:categories.slice(1)},
    {categories:[categories[0],categories[0],categories[2]]},{categories:[...categories,categories[0]]},
    ...[null,-1,51,0.5,'4'].map(remaining=>({categories:[{...categories[0],remaining},...categories.slice(1)]}))]){
    s.inventory={serverRemaining:5,categories,...patch}
    await assert.rejects(s.check())
  }
  assert.equal(s.claimed,0)
})

const route='/operon/readiness'
function request(server,rev=revision,path=route,method='GET') {
  return fetch('http://127.0.0.1:'+server.address().port+path,{
    method,headers:rev?{'X-Operon-Revision':rev}:{},signal:AbortSignal.timeout(3000),
  })
}
async function local(t,check) {
  const server=createReadinessServer(check)
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.close();server.closeAllConnections()})
  return server
}

test('고정 GET 경로와 UUID만 허용하고 응답과 오류에서 비공개 설정을 제외한다',async t=>{
  let calls=0,answer=()=>({...report,token:'secret',classes:report.classes.map(c=>({...c,role:'private'}))})
  const server=await local(t,async rev=>{calls++;assert.equal(rev,revision);return answer()})
  async function fails(status,...args){
    const response=await request(server,...args)
    assert.equal(response.status,status)
    assert.equal(response.headers.get('cache-control'),'no-store')
    assert.equal(await response.text(),'')
  }
  await fails(404,revision,route+'?other=true')
  await fails(405,revision,route,'POST')
  await fails(400,null)
  await fails(400,'bad')
  assert.equal(calls,0)
  const ok=await request(server)
  assert.equal(ok.status,200)
  assert.equal(ok.headers.get('cache-control'),'no-store')
  assert.deepEqual(await ok.json(),report)
  answer=()=>{throw Error('DRAFT_CHANGED')}
  await fails(409)
  answer=()=>({...report,revision:randomUUID()})
  await fails(409)
  answer=()=>{throw Error('sensitive upstream diagnostic')}
  await fails(503)
  for(const classes of [[],[report.classes[0],report.classes[0]],[{classId:'invalid name',remaining:5}],
    [{classId:'online',remaining:-1}],[{classId:'online',remaining:501}]]){
    answer=()=>({revision,classes})
    await fails(503)
  }
})

test('동일 버전 동시 점검을 합치되 다른 버전은 대기시키지 않고 완료 결과는 재사용하지 않는다',async t=>{
  let calls=0
  const gate=Promise.withResolvers()
  const server=await local(t,async()=>{calls++;await gate.promise;return report})
  const entered=once(server,'request')
  const first=request(server)
  await entered
  const joined=once(server,'request')
  const second=request(server)
  await joined
  const busy=await request(server,randomUUID())
  gate.resolve()
  assert.equal(busy.status,503)
  assert.deepEqual(await (await first).json(),report)
  assert.deepEqual(await (await second).json(),report)
  assert.equal(calls,1)
  assert.deepEqual(await (await request(server)).json(),report)
  assert.equal(calls,2)
})

test('내부 점검은 명시적으로 켠 전용 모드와 반복 작업에서만 열고 종료 시 닫는다',async t=>{
  const s=fixture()
  const enabled={...env,REGULAR27_DISCORD_READINESS_ENABLED:'true'}
  const worker={...enabled,REGULAR27_DISCORD_BOT_ENABLED:'true',REGULAR27_DISCORD_LOOP_ENABLED:'true',
    REGULAR27_DISCORD_FROM:'2027-01-01T00:00:00+09:00'}
  const original=Server.prototype.listen
  const started=[]
  // Verify the deployment address without ever listening outside this machine.
  t.mock.method(Server.prototype,'listen',function(options){
    assert.deepEqual(options,{host:'::',port:8791})
    started.push(this)
    return original.call(this,0,'127.0.0.1')
  })
  await assert.rejects(run(['serve-check','fixture'],env,s.deps),/READINESS_DISABLED/)
  for(const command of ['serve-check','worker'])
    await assert.rejects(run([command,'fixture'],{...worker,RAILWAY_PUBLIC_DOMAIN:'public.invalid'},s.deps),/READINESS_DISABLED/)
  await run(['inspect'],enabled,s.deps)
  await run(['check','fixture'],enabled,s.deps)
  await assert.rejects(run(['preflight','fixture'],enabled,s.deps),/MAPPING_REQUIRED/)
  await run(['one','fixture','R27-001',randomUUID(),id(30)],worker,s.deps)
  assert.equal(started.length,0)
  for(const command of ['serve-check','worker']){
    const abort=new AbortController()
    const claims=s.claimed
    const pending=run([command,'fixture'],worker,{...s.deps,signal:abort.signal})
    const server=started.at(-1)
    try{
      await once(server,'listening')
      assert.deepEqual(await (await request(server)).json(),report)
      assert.equal(s.claimed-claims,command==='worker'?1:0)
    } finally {
      abort.abort()
      assert.deepEqual(await pending,{stopped:true})
    }
    assert.equal(server.listening,false)
  }
  assert.equal(started.length,2)
})

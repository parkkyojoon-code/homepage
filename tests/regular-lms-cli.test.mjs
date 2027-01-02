import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {run} from '../scripts/regular-lms.cjs'

const dbName='isolated_test', studentKey='R27-008', registrationId=randomUUID()
const origin='https://test.example.org'
const env={
  REGULAR27_ORIGIN:origin, REGULAR27_DATABASE_NAME:dbName, REGULAR27_SHEET_ID:'regular_lms_fixture_roster',
  DAECHION_TENANT_ID:'fixture', DAECHION_API_KEY:'x'.repeat(32),
  DAECHION_CONTENT_BROWSER_ENABLED:'true', DAECHION_CONTENT_BROWSER_VERIFIED:'true',
  DAECHION_BROWSER_STORAGE_STATE:JSON.stringify({cookies:[{domain:'parkkyojoon.daechion.com'}],origins:[]}),
  DAECHION_BILLING_CALLBACK_URL:origin+'/api/daechion/payssam/notification',
  PAYSSAM_API_KEY:'example', PAYSSAM_MEMBER:'member', PAYSSAM_MERCHANT:'merchant',
}
const enabled={...env,REGULAR27_LMS_ENABLED:'true'}
const loop={...enabled,REGULAR27_LMS_LOOP_ENABLED:'true',REGULAR27_LMS_FROM:'2027-01-01T00:00:00+09:00'}
const one=['one',dbName,studentKey,registrationId], worker=['worker',dbName]

function fixture(ready=true) {
  const queries=[]
  const db={async query(sql,args) {
    queries.push(sql)
    if (sql==='SELECT missing FROM regular27.lms_source_check') return {rows:[{missing:false}]}
    if (sql.includes('current_database()')) {
      return {rows:[{name:dbName,matched:args[0]===env.REGULAR27_SHEET_ID,ready}]}
    }
    assert.match(sql,/^SELECT [\w,]+ FROM [\w.]+ LIMIT 0$/)
    return {rows:[]}
  }}
  const deps={withClient:fn=>fn(db),chromium:{},fetcher:()=>assert.fail('unexpected network'),
    checkWaiting:()=> 'empty',runNext:()=>assert.fail('unexpected registration')}
  return {db,deps,queries}
}

test('정규 LMS 점검은 접속 정보와 필요한 테이블만 확인한다',async()=>{
  const {deps,queries}=fixture()
  assert.deepEqual(await run(['check'],env,deps),{schema:'regular27',configured:true,rosterReady:true})
  for (const table of ['regular27.lms_jobs','regular27.lms_grants','regular27.bills','daechion_automation.browser_sessions'])
    assert.ok(queries.some(sql=>sql.includes(table)))
  assert.ok(queries.some(sql=>sql.includes('first_video_verified')))
  assert.equal((await run(['check',dbName],env,fixture(false).deps)).rosterReady,false)
  await assert.rejects(run(['check','other'],env,deps),/DATABASE_MISMATCH/)
  await assert.rejects(run(['check'],{...env,DAECHION_BROWSER_STORAGE_STATE:'{}'},deps),/CONTENT_BROWSER_AUTH_REQUIRED/)
  await assert.rejects(run(['check'],{...env,DAECHION_CONTENT_BROWSER_VERIFIED:'false'},deps),/CONTENT_BROWSER_DISABLED/)
  await assert.rejects(run(['check'],{...env,REGULAR27_ORIGIN:'https://other.example.org'},deps),/INVALID_BILLING_CALLBACK/)
})

test('실행과 반복은 별도로 켜며, 명단·대상·시작 시각이 불명확하면 처리하지 않는다',async()=>{
  const {deps}=fixture()
  await assert.rejects(run(one,env,deps),/LMS_DISABLED/)
  await assert.rejects(run(one.slice(0,3),enabled,deps),/INVALID_COMMAND/)
  await assert.rejects(run(['one',dbName,'R26-001',registrationId],enabled,deps),/INVALID_COMMAND/)
  await assert.rejects(run(['one',dbName,studentKey,'invalid'],enabled,deps),/INVALID_COMMAND/)
  await assert.rejects(run([...worker,studentKey],loop,deps),/INVALID_COMMAND/)
  await assert.rejects(run(worker,enabled,deps),/LOOP_DISABLED/)
  await assert.rejects(run(worker,{...loop,REGULAR27_LMS_FROM:'2027-01-01T00:00:00'},deps),/START_TIME_REQUIRED/)
  await assert.rejects(run(one,{...enabled,REGULAR27_SHEET_ID:'different_roster_fixture'},deps),/ROSTER_FILE_MISMATCH/)
  await assert.rejects(run(one,enabled,fixture(false).deps),/REGULAR_NOT_READY/)
})

test('지정 실행은 공유 세션과 읽기 전용 결제 조회로 접수 한 건만 전달한다',async()=>{
  const {deps,db}=fixture()
  let calls=0
  deps.makeAccess=(_,api,{sessions})=>{
    assert.equal(typeof sessions.run,'function')
    assert.equal(typeof api.student,'function')
    return {isAvailable:()=>true}
  }
  deps.runNext=async(client,ports,scope)=>{
    calls++
    assert.equal(client,db)
    assert.deepEqual(scope,{studentKey,registrationId})
    assert.equal(ports.tenantId,env.DAECHION_TENANT_ID)
    assert.equal(typeof ports.payment.read,'function')
    assert.equal(ports.payment.send,undefined)
    return 'done'
  }
  assert.deepEqual(await run(one,loop,deps),{lms:'done'})
  assert.equal(calls,1)
  deps.runNext=async()=> 'manual'
  assert.deepEqual(await run(one,loop,deps),{lms:'manual'})
})

test('개별 청구 점검은 지정 신청만 조회하고 미설치된 과거 주문 연결을 보고한다',async()=>{
  const {deps,db}=fixture()
  deps.checkWaiting=async(client,ports,scope)=>{
    assert.equal(client,db)
    assert.deepEqual(scope,{studentKey,registrationId})
    assert.equal(ports.payment.send,undefined)
    return 'ready'
  }
  const args=['check-one',dbName,studentKey,registrationId]
  await assert.rejects(run(args.slice(0,3),enabled,deps),/INVALID_COMMAND/)
  assert.deepEqual(await run(args,enabled,deps),{preflight:'ready'})
  const query=db.query
  db.query=async(sql,args)=>sql.includes('lms_source_check') ? {rows:[{missing:true}]} : query(sql,args)
  await assert.rejects(run(['check'],env,deps),/REGULAR_LMS_CLAIM_SOURCES_REQUIRED/)
  await assert.rejects(run(args,enabled,deps),/REGULAR_LMS_CLAIM_SOURCES_REQUIRED/)
})

test('장애 후 대기 시간을 늘리고 정상 복귀 후 종료 요청을 따른다',async t=>{
  const {deps}=fixture()
  const output=t.mock.method(console,'error',()=>{})
  const stop=new AbortController()
  const waits=[],scopes=[]
  deps.signal=stop.signal
  deps.runNext=async(_,ports,scope)=>{
    scopes.push(scope)
    if (scopes.length<=2) throw Error('sensitive exception')
    return 'empty'
  }
  deps.pause=async ms=>{ waits.push(ms); if (waits.length===3) stop.abort() }
  assert.deepEqual(await run(worker,loop,deps),{stopped:true})
  assert.deepEqual(waits,[5000,10000,5000])
  assert.deepEqual(scopes,Array(3).fill({from:loop.REGULAR27_LMS_FROM}))
  assert.deepEqual(output.mock.calls.map(call=>call.arguments),Array(2).fill(['REGULAR_LMS_STEP_FAILED']))
})

test('브라우저 종료 불명 시 DB 후속 처리 대기 중에도 작업자를 즉시 격리한다',{timeout:4000},async()=>{
  const {deps}=fixture()
  let available=true
  deps.makeAccess=()=>({isAvailable:()=>available})
  deps.runNext=()=>{ available=false; return new Promise(()=>{}) }
  await assert.rejects(run(worker,loop,deps),/REGULAR_LMS_BROWSER_RESTART_REQUIRED/)
  await assert.rejects(run(one,enabled,deps),/REGULAR_LMS_BROWSER_RESTART_REQUIRED/)
  available=true
  deps.runNext=async()=>{throw Object.assign(Error('private'),{browserTerminationUnconfirmed:true})}
  await assert.rejects(run(one,enabled,deps),/REGULAR_LMS_BROWSER_RESTART_REQUIRED/)
})

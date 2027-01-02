import assert from 'node:assert/strict'
import test from 'node:test'
import {run} from '../scripts/regular-live.cjs'

const origin='https://pkjmath.com'
const env={
  REGULAR27_DATABASE_NAME:'fixture', REGULAR27_SHEET_ID:'test_roster_for_read_only',
  REGULAR27_ORIGIN:origin,DAECHION_BILLING_CALLBACK_URL:origin+'/api/daechion/payssam/notification',
  PAYSSAM_API_KEY:'sample',PAYSSAM_MEMBER:'fixture',PAYSSAM_MERCHANT:'fixture',
  DAECHION_TENANT_ID:'fixture',DAECHION_API_KEY:'x'.repeat(32),
  DAECHION_CONTENT_BROWSER_ENABLED:'true',DAECHION_CONTENT_BROWSER_VERIFIED:'true',
  DAECHION_BROWSER_STORAGE_STATE:JSON.stringify({cookies:[{domain:'parkkyojoon.daechion.com'}],origins:[]}),
  REGULAR27_WELCOME_NOTION_URL:'https://academy.notion.site/guide-0123456789abcdef0123456789abcdef',
  REGULAR27_WELCOME_GUIDE_REVIEWED:'true',SOLAPI_API_KEY:'sample',SOLAPI_API_SECRET:'example',
  REGULAR27_ALIMTALK_PF_ID:'fixture',REGULAR27_ALIMTALK_ONLINE_TEMPLATE_ID:'online',
  REGULAR27_ALIMTALK_OFFLINE_TEMPLATE_ID:'offline',REGULAR27_ALIMTALK_REISSUE_TEMPLATE_ID:'reissue',
}

function fixture(ready=true) {
  const queries=[]
  const db={async query(sql) {
    assert.match(sql,/^SELECT /)
    queries.push(sql)
    if (sql.includes('regular27.lms_source_check')) return {rows:[{missing:false}]}
    return {rows:[{name:'fixture',matched:true,ready,db:'fixture',imported:'123.45'}]}
  }}
  const unexpected=()=>assert.fail('unexpected request')
  return {queries,withClient:fn=>fn(db),fetcher:unexpected,fetch:unexpected,chromium:{}}
}

test('운영 점검은 잘못된 명령, 명단 누락, 비활성 상태에서 작업을 시작하지 않는다',async()=>{
  const deps=fixture()
  for (const args of [['discord'],['cards','once'],['welcome','verify','extra']])
    await assert.rejects(run(args,env,deps),/INVALID_COMMAND/)
  assert.equal(deps.queries.length,0)
  await assert.rejects(run(['billing','verify'],env,fixture(false)),/REGULAR_NOT_READY/)
  assert.deepEqual(await run(['billing','verify'],env,deps),{task:'billing',verified:true})
  assert.ok(deps.queries.some(q=>q.includes('regular27.bills')))
  await assert.rejects(run(['billing'],env,deps),/BILLING_DISABLED/)
})

test('대치온은 API 소속과 권한을 확인하고 수강 등록은 하지 않는다',async()=>{
  const deps=fixture()
  const scopes=['students:read','students:write','lectures:read','enrollments:write']
  deps.fetcher=async(url,init)=>{
    assert.equal(url,'https://api.daechion.com/v1/me')
    assert.equal(init.method,'GET')
    return Response.json({tenantId:'fixture',keyId:1,scopes})
  }
  assert.deepEqual(await run(['lms','verify'],env,deps),{task:'lms',verified:true})
  assert.equal(deps.queries.filter(q=>q.includes('phone_claims')).length,2)
  scopes.pop()
  await assert.rejects(run(['lms','verify'],env,deps),/API_SCOPE_MISSING/)
})

test('안내와 재발급은 각각 웹 준비 상태까지 확인한다',async()=>{
  for (const task of ['welcome','reissue']) {
    const deps=fixture()
    let checks=0
    deps.fetch=async(url,init)=>{
      assert.equal(url,origin+'/api/regular/discord')
      assert.equal(JSON.parse(init.body).action,'readiness')
      assert.equal(init.headers['X-Regular-Reissue'],task==='reissue'?'1':undefined)
      checks++
      return new Response(null,{status:204,headers:{'X-Regular-Welcome':'ready-v1','X-Regular-Reissue':'ready-v1'}})
    }
    assert.deepEqual(await run([task,'verify'],env,deps),{task,verified:true})
    assert.equal(checks,1)
  }
})

test('학생카드는 DB 조회 후 시트 읽기 실패 시 중지한다',async()=>{
  const deps=fixture()
  const config={spreadsheetId:'fixture_form_for_readonly',sheetId:0,title:'응답',startsAt:'2027-01-01T00:00:00+09:00',
    headers:{timestamp:'제출',name:'이름',studentPhone:'본인',guardianPhone:'보호자',class:'지역',address:null},
    classAnswers:{online:['온라인 수강생']}}
  const methods=[]
  deps.api={async call(method){methods.push(method);throw Error('private diagnostic')}}
  await assert.rejects(run(['cards','verify'],{...env,REGULAR27_CARD_CONFIG:JSON.stringify(config)},deps),/CARD_READ_UNCONFIRMED/)
  assert.ok(deps.queries.some(q=>q.includes('regular27.card_board')))
  assert.deepEqual(methods,['GET'])
})

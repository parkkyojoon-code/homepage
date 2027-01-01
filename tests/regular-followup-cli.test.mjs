import assert from 'node:assert/strict'
import test from 'node:test'
import {randomUUID} from 'node:crypto'
import {run} from '../scripts/regular-followup.cjs'
import {cardApi} from '../.regular-build/lib/regular/card-api.js'
import {safeCardUrl,safeNotionUrl} from '../.regular-build/lib/regular/welcome-links.js'

const guide='https://academy.notion.site/guide-0123456789abcdef0123456789abcdef'
const form='https://docs.google.com/forms/d/e/1FAIpQLTestViewLink12345/viewform'
const env={REGULAR27_DATABASE_NAME:'fixture',REGULAR27_SHEET_ID:'student-roster',
  REGULAR27_ORIGIN:'https://school.test',REGULAR27_WELCOME_NOTION_URL:guide,
  REGULAR27_WELCOME_FROM:'2027-01-01T00:00:00+09:00'}
const config={spreadsheetId:'fixture_form_for_readonly',sheetId:0,title:'응답',startsAt:env.REGULAR27_WELCOME_FROM,
  headers:{timestamp:'제출',name:'이름',studentPhone:'본인',guardianPhone:'보호자',class:'지역',address:null},
  classAnswers:{online:['온라인 수강생']}}
const once=['welcome','one','fixture','R27-009',randomUUID()]
const enabled={...env,REGULAR27_WELCOME_ENABLED:'true'}
const ready={...enabled,REGULAR27_WELCOME_GUIDE_REVIEWED:'true'}
const credentials=JSON.stringify({client_email:'reader@sample.iam.gserviceaccount.com',
  private_key:'-----BEGIN PRIVATE KEY-----\nfixture only'})

test('학생용 공개 주소만 허용하며 계정 선택이나 공유용 쿼리를 제거한다',()=>{
  assert.equal(safeNotionUrl(guide+'?source=copy_link'),guide)
  assert.equal(safeCardUrl(form+'?usp=send_form&pli=1&authuser=0'),form)
  assert.equal(safeCardUrl('https://forms.gle/FakeLink123'),'https://forms.gle/FakeLink123')
  for (const input of [undefined,{},'https://','javascript:alert(0)',guide+'?private=yes',
    guide+'#link=abc',guide.replace('site','site.example.com'),guide.replace('academy','secret@academy'),
    guide.replace('https','http'),guide+'%0A',form.replace('viewform','edit'),form+'?entry.1=sample',
    form+'#link=abc','https://docs.google.com/spreadsheets/d/test/edit','https://forms.gle.attacker.test/evil1234']) {
    assert.equal(safeNotionUrl(input),null)
    assert.equal(safeCardUrl(input),null)
  }
})

test('작업자 스위치와 기능별 명령·대상·안내 검수 조건을 실제 연결 전에 확인한다',async()=>{
  let calls=0
  const deps={withClient(){calls++;throw Error('unexpected')}}
  for (const [args,values,expected] of [
    [once,env,/FOLLOWUP_DISABLED/],
    [['cards','once','fixture'],env,/FOLLOWUP_DISABLED/],
    [['cards','verify'],env,/FOLLOWUP_DISABLED/],
    [['cards','verify','fixture'],env,/INVALID_COMMAND/],
    [['welcome','verify'],ready,/INVALID_COMMAND/],
    [once,enabled,/GUIDE_NOT_VERIFIED/],
    [once.slice(0,-1),ready,/INVALID_COMMAND/],
    [[...once,'extra'],ready,/INVALID_COMMAND/],
    [['welcome','once','fixture'],ready,/INVALID_COMMAND/],
    [['cards','one',...once.slice(2)],ready,/INVALID_COMMAND/],
    [['welcome','worker','fixture'],ready,/LOOP_DISABLED/],
    [['welcome','worker','fixture'],{...ready,REGULAR27_WELCOME_LOOP_ENABLED:'true',REGULAR27_WELCOME_FROM:''},/INVALID_CUTOFF/],
    [['cards','worker','fixture'],{...env,REGULAR27_CARD_ENABLED:'true'},/LOOP_DISABLED/],
    [['cards','check','fixture'],{...env,REGULAR27_CARD_CONFIG:JSON.stringify(config),
      REGULAR27_SHEET_ID:config.spreadsheetId},/INVALID_CARD_TARGET/],
  ]) await assert.rejects(run(args,values,deps),expected)
  assert.equal(calls,0)
})

test('두 작업자의 check는 각자의 설정과 DB만 확인하고 발송·외부 조회·기록을 하지 않는다',async()=>{
  const db={async query(sql) {
    assert.match(sql,/^SELECT /)
    return {rows:[{name:'fixture'}]}
  }}
  const deps={withClient:fn=>fn(db)}
  const kakao={...env,REGULAR27_ORIGIN:'https://pkjmath.com',SOLAPI_API_KEY:'fake-key',
    SOLAPI_API_SECRET:'fake',REGULAR27_ALIMTALK_PF_ID:'test-profile',
    REGULAR27_ALIMTALK_ONLINE_TEMPLATE_ID:'online',REGULAR27_ALIMTALK_OFFLINE_TEMPLATE_ID:'offline',
    REGULAR27_ALIMTALK_REISSUE_TEMPLATE_ID:'reissue'}
  assert.deepEqual(await run(['welcome','check','fixture'],kakao,deps),{welcome:'config_checked'})
  assert.deepEqual(await run(['reissue','check','fixture'],kakao,deps),{reissue:'config_checked'})
  for (const field of Object.keys(kakao).filter(key=>/^(REGULAR27_ALIMTALK_|SOLAPI_)/.test(key))) {
    await assert.rejects(run(['welcome','check','fixture'],{
      ...kakao,[field]:'',SOLAPI_SENDER:'01000000000',
    },deps),/^Error: ALIMTALK_CONFIGURATION_REQUIRED$/)
  }
  assert.deepEqual(await run(['cards','check','fixture'],{REGULAR27_DATABASE_NAME:'fixture',REGULAR27_SHEET_ID:'student-roster',
    REGULAR27_CARD_CONFIG:JSON.stringify(config),REGULAR27_CARD_GOOGLE_CREDENTIALS:credentials},deps),{cards:'config_checked'})
  await assert.rejects(run(once,ready,{provider:{},withClient:fn=>fn({query:async()=>({rows:[{name:'other'}]})})}),/DATABASE_MISMATCH/)
})

test('안내 사전 점검은 알림톡 설정이나 발송 권한 없이 허용된 학생용 웹과 명단만 확인한다',async()=>{
  const args=['welcome','preflight','fixture']
  const config={...env,REGULAR27_ORIGIN:'https://regular27-link-check-production.up.railway.app',
    REGULAR27_WELCOME_GUIDE_REVIEWED:'true'}
  let checked=0
  const deps={
    withClient:fn=>fn({query:async sql=>{
      assert.match(sql,/^SELECT /)
      return {rows:[{name:'fixture',db:'fixture',imported:'123.45'}]}
    }}),
    fetch:async(url,init)=>{
      checked++
      assert.equal(url,config.REGULAR27_ORIGIN+'/api/regular/discord')
      assert.equal(JSON.parse(init.body).action,'readiness')
      return new Response(null,{status:204,headers:{'X-Regular-Welcome':'ready-v1'}})
    },
  }
  await assert.rejects(run(args,env,deps),/GUIDE_NOT_VERIFIED/)
  await assert.rejects(run([...args,'other'],config,deps),/INVALID_COMMAND/)
  await assert.rejects(run(['cards','preflight','fixture'],config,deps),/INVALID_COMMAND/)
  for (const task of ['welcome','reissue']) {
    await assert.rejects(run([task,'preflight','fixture'],ready,deps),/ALIMTALK_CONFIGURATION_REQUIRED/)
  }
  assert.deepEqual(await run(args,config,deps),{welcome:'web_checked'})
  assert.equal(checked,1)
})

test('학생카드 전용 연결은 지정 파일 외 조회와 변경 요청을 네트워크 전에 거절한다',async()=>{
  const api=cardApi(credentials,config.spreadsheetId)
  const path='/spreadsheets/'+config.spreadsheetId+'?fields=spreadsheetId'
  await assert.rejects(api.call('POST',path,{}),/INVALID_CARD_TARGET/)
  await assert.rejects(api.call('GET',path,{}),/INVALID_CARD_TARGET/)
  await assert.rejects(api.call('GET','/spreadsheets/other?fields=id'),/INVALID_CARD_TARGET/)
  await assert.rejects(api.call('GET','/spreadsheets/'+config.spreadsheetId+'/values/A1'),/INVALID_CARD_TARGET/)
})

test('cards verify는 실제 시트 읽기를 시도하며 어떤 DB나 발송 서비스도 호출하지 않는다',async()=>{
  let reads=0, dbCalls=0
  await assert.rejects(run(['cards','verify'],{...env,REGULAR27_CARD_ENABLED:'true',
    REGULAR27_CARD_CONFIG:JSON.stringify(config)},{
    api:{async call(method){if (method==='GET') reads++; throw Error('private sample')}},
    withClient(){dbCalls++;throw Error('unexpected')},
  }),/^Error: CARD_READ_UNCONFIRMED$/)
  assert.equal(reads,1)
  assert.equal(dbCalls,0)
})

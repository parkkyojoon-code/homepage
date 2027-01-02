import assert from 'node:assert/strict'
import { it } from 'node:test'
import { settings } from '../workers/regular/link-check/config.cjs'
import { allowed, localRequest, prepareWebEnvironment } from '../workers/regular/link-check/server.cjs'
import { operate } from '../workers/regular/link-check/operator.cjs'

const env={RAILWAY_SERVICE_NAME:'regular27-link-check',RAILWAY_PUBLIC_DOMAIN:'example-check.up.railway.app'}
it('실결제 검수는 전용 웹과 전용 DB로만 연결하고 현장등록과 학생 확정을 차단한다',async()=>{
  const pinned={...env,REGULAR27_LINK_PAID_MODE:'paid',REGULAR27_LINK_DB_PASSWORD:'a'.repeat(64),
    REGULAR27_LINK_DB_PIN:'B'.repeat(64),REGULAR27_WELCOME_GUIDE_REVIEWED:'true',
    RAILWAY_SERVICE_ID:'080e2db7-96cf-4810-a0ae-98d90e99b889',RAILWAY_PROJECT_ID:'75da712b-20f4-43f2-a63f-83983335ec97',
    RAILWAY_ENVIRONMENT_ID:'f147765c-61a7-4cf6-a871-04572a020ef7',
    RAILWAY_PUBLIC_DOMAIN:'regular27-link-check-production.up.railway.app'}
  for(const key of Object.keys(pinned))assert.throws(()=>settings({...pinned,[key]:'wrong'}))
  const cfg=settings({...pinned,REGULAR27_DISCORD_LOGIN_ONLY:'false',DAECHION_DATABASE_URL:'unexpected'})
  assert.equal(cfg.REGULAR27_SHEET_ID,'isolated-operon-payment-qa-only')
  assert.equal(cfg.REGULAR27_DISCORD_LOGIN_ONLY,'true')
  assert.match(cfg.DAECHION_DATABASE_URL,/^postgresql:\/\/operon_link_reader:.*@postgres\.railway\.internal:5432\/operon_link_checkout_qa\?sslmode=verify-ca&/)
  for(const command of ['prepare','send-welcome','send-reissue'])
    await assert.rejects(operate(null,command,pinned),/LINK_CHECK_REFUSED/)
})
it('자체 점검은 다른 호스트와 로그인 콜백, 관리자 경로로 요청을 보내지 않는다',async()=>{
  const post=localRequest(env.RAILWAY_PUBLIC_DOMAIN,8080)
  const origin='https://'+env.RAILWAY_PUBLIC_DOMAIN
  for(const url of ['https://pkjmath.com/api/regular/discord',origin+'/api/regular/discord/callback',origin+'/admin'])
    await assert.rejects(post(url,{method:'POST'}),/LINK_CHECK_PATH/)
  await assert.rejects(post(origin+'/api/regular/discord',{method:'GET'}),/LINK_CHECK_PATH/)
})

it('검수 웹에서 알림톡·문자·봇 발송 설정을 제거하고 로그인 복귀와 재발급 요청만 유지한다',()=>{
  const login={REGULAR27_DISCORD_CLIENT_ID:'fixture-app',REGULAR27_DISCORD_CLIENT_SECRET:'fixture-secret',
    REGULAR27_WELCOME_GUIDE_REVIEWED:'true',REGULAR27_WELCOME_NOTION_URL:'https://example.test/guide',
    REGULAR27_CARD_URL:'https://example.test/card'}
  const fields=['SOLAPI_API_KEY','SOLAPI_API_SECRET','SOLAPI_SENDER','SOLAPI_FUTURE_KEY',
    'REGULAR27_ALIMTALK_PF_ID','REGULAR27_ALIMTALK_ONLINE_TEMPLATE_ID','REGULAR27_ALIMTALK_OFFLINE_TEMPLATE_ID',
    'REGULAR27_ALIMTALK_REISSUE_TEMPLATE_ID','REGULAR27_ALIMTALK_FUTURE_KEY','regular27_alimtalk_test',
    'REGULAR27_DISCORD_BOT_TOKEN','REGULAR27_QA_PHONE','PGPASSWORD','DATABASE_URL','DAECHION_API_KEY']
  const web={...env,...login,...Object.fromEntries(fields.map(key=>[key,'fixture'])),REGULAR27_DISCORD_LOGIN_ONLY:'false'}
  prepareWebEnvironment(web)
  assert.deepEqual(web,{...env,...login,...settings(env)})
  assert.equal(web.REGULAR27_DISCORD_LOGIN_ONLY,'true')
  assert.equal(web.REGULAR27_DISCORD_REISSUE_ENABLED,'true')
})

it('검수 웹은 고정된 소켓과 공개 경로만 사용한다',()=>{
  assert.throws(()=>settings({...env,RAILWAY_SERVICE_NAME:'homepage'}))
  assert.throws(()=>settings({...env,RAILWAY_PUBLIC_DOMAIN:'pkjmath.com'}))
  const configuration=settings({...env,DAECHION_DATABASE_URL:'invalid',REGULAR27_DISCORD_LOGIN_ONLY:'false'})
  assert.equal(configuration.REGULAR27_DISCORD_LOGIN_ONLY,'true')
  assert.match(configuration.DAECHION_DATABASE_URL,/regular27_link_check\?host=%2Ftmp$/)
  for (const path of ['/','/admin','/api/regular/apply','/api/admin/regular','/api/regular/discord/send',
    '/regular/discord/../../admin','/_next/static/../admin.js','/_next/static/%2e%2e/bad.css']) {
    for (const method of ['GET','POST','PATCH']) assert.equal(allowed(method,path),false)
  }
  assert.equal(allowed('GET','/regular/discord?auth=failed'),true)
  assert.equal(allowed('GET','/d'),true)
  assert.equal(allowed('GET','/d?link=anything'),false)
  assert.equal(allowed('POST','/d'),false)
  assert.equal(allowed('GET','/_next/static/chunks/01234.js'),true)
  assert.equal(allowed('GET','/api/regular/discord/callback?code=test'),true)
  assert.equal(allowed('POST','/api/regular/discord'),true)
  assert.equal(allowed('POST','/api/regular/discord/reissue'),true)
  assert.equal(allowed('POST','/regular/discord'),false)
})

it('승인된 한 사람에게만 안내 1회와 요청된 재발급 1회를 허용한다',async()=>{
  const calls=[]
  const status={bound:false,welcome:null,pending:0,dispatched:0}
  const db={async query(sql){
    if (sql.includes('pg_try_advisory_lock')) return {rows:[{locked:true}]}
    if (sql.includes('pg_advisory_unlock')) return {rows:[]}
    if (sql.includes('discord_eligible')) return {rows:[{registration_id:'fixture',student_key:'R27-990027'}]}
    return {rows:[status]}
  }}
  const step=command=>operate(db,command,env,async args=>{calls.push(args)})
  await step('status')
  await assert.rejects(step('worker'),/REFUSED/)
  await assert.rejects(step('send-reissue'),/REFUSED/)
  assert.equal(calls.length,0)
  await step('send-welcome')
  assert.deepEqual(calls,[['reissue','preflight','regular27_link_check'],['welcome','one','regular27_link_check','R27-990027','fixture']])
  for (const welcome of ['sending','review','accepted']) {
    status.welcome=welcome
    await assert.rejects(step('send-welcome'),/REFUSED/)
    await assert.rejects(step('send-reissue'),/REFUSED/)
  }
  status.pending=1
  await step('send-reissue')
  assert.deepEqual(calls[2],['reissue','once','regular27_link_check'])
  status.dispatched=1
  await assert.rejects(step('send-reissue'),/REFUSED/)
  status.bound=true
  await assert.rejects(step('send-welcome'),/BOUND/)
  assert.equal(calls.length,3)
})

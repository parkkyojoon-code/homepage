import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { after, before, beforeEach, describe, it } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { discordStudent, discordCallback, discordWebPorts } from '../.regular-build/lib/regular/discord-http.js'
import { issueDiscord } from '../.regular-build/lib/regular/discord-store.js'
import { adminBoard, confirmOnsite } from '../.regular-build/lib/regular/ledger.js'
import { makeOperon } from '../.regular-build/lib/regular/operon.js'

const origin='https://enroll.example.test'
const route=origin+'/api/regular/discord'
const issuer='https://discord.com'
const env={
  REGULAR27_DISCORD_ENABLED:'true',REGULAR27_ORIGIN:origin,REGULAR27_SHEET_ID:'fixture-roster',
  REGULAR27_DISCORD_CLIENT_ID:'991234567890123456',REGULAR27_DISCORD_CLIENT_SECRET:'fixture-secret',
}
const offer=makeOperon({
  onlineTuition:10500,offlineTuition:10700,textbookFee:2000,lectureId:'10',lessonId:'20',offlineLectureIds:['10'],
  classes:[{classId:'sat',campus:'검수관',schedule:'토요일 오전'}],
},{tenantId:'fixture',lectures:[{id:'10',name:'검수',opened:true,lessons:[{id:'20',name:'1~4주'}]}]},true)
const user={id:'991234567890123457',username:'fixture_student'}
const privateData=/fixture-(?:access|refresh|secret|roster|code)|01000001111|가상 학생|R27-008|등록 담당자|example\.invalid/
const hash=s=>createHash('sha256').update(s).digest('base64url')

// Only the in-memory registration database and this Discord double are used.
describe('학생 본인 문자와 디스코드 로그인',()=>{
  const db=new PGlite()
  let ports,registration,token,calls,account,scope
  before(async()=>{
    for (const file of ['001_initial.sql','002_billing.sql','003_lms.sql','004_discord.sql','005_welcome.sql','006_recovery.sql','007_admin_edits.sql','008_manual_lms.sql','009_external_paid.sql'])
      await db.exec(readFileSync(new URL('../db/regular/'+file,import.meta.url),'utf8'))
  })
  after(async()=>db.close())
  beforeEach(async()=>{
    await db.exec('TRUNCATE regular27.students CASCADE')
    await db.query('UPDATE regular27.intake SET offer=$1,roster_imported_at=now(),roster_file=$2,next_number=8',
      [JSON.stringify(offer),env.REGULAR27_SHEET_ID])
    const {classes}=await adminBoard(db)
    const result=await confirmOnsite(db,randomUUID(),{
      student:{name:'가상 학생',studentPhone:'01000001111'},classId:classes[0].classId,
      evidence:{kind:'roster',reference:'검수 명단'},checkedBy:'등록 담당자',
    })
    registration=result.registration
    token=(await issueDiscord(db,registration.id,registration.studentKey,false)).token
    calls=[]
    scope='identify'
    account={...user,email:'private@example.invalid'}
    ports={...discordWebPorts(env),run:fn=>fn(db),fetch:async(url,options)=>{
      calls.push({url,...options})
      if (url===issuer+'/api/oauth2/token') return Response.json({
        access_token:'fixture-access',refresh_token:'fixture-refresh',token_type:'Bearer',scope,
      })
      if (url===issuer+'/api/v10/users/@me') return Response.json(account)
      if (url===issuer+'/api/oauth2/token/revoke') return new Response(null,{status:204})
      throw Error('unexpected destination')
    }}
  })

  async function post(data,cookie='',status=200,overrides={}) {
    const response=await discordStudent(new Request(route,{
      method:'POST',headers:{Origin:origin,'Content-Type':'application/json',Cookie:cookie,...overrides},
      body:JSON.stringify(data),
    }),ports)
    assert.equal(response.status,status)
    assert.match(response.headers.get('cache-control'),/no-store/)
    assert.equal(response.headers.get('referrer-policy'),'no-referrer')
    const view=await response.json()
    assert.doesNotMatch(JSON.stringify(view),privateData)
    assert.ok(!JSON.stringify(view).includes(token))
    if (status>=400) assert.deepEqual(Object.keys(view),['error'])
    if (status===429) assert.equal(response.headers.get('retry-after'),'5')
    const set=response.headers.get('set-cookie')
    if (set) {
      assert.match(set,/^__Host-[^=]+=[\w-]{43}; Path=\/; Max-Age=(86400|600); HttpOnly; Secure; SameSite=Lax$/)
      assert.ok(!set.includes(token))
    }
    return {view,cookie:set?.split(';')[0]}
  }
  const open=()=>post({action:'open',token})
  const status=async session=>(await post({action:'status'},session)).view
  const link=async()=>(await db.query('SELECT * FROM regular27.discord_links')).rows[0]
  it('검토 전 공통 안내는 웹에 노출하지 않는다',()=>{
    const configured={...env,REGULAR27_WELCOME_NOTION_URL:'https://example.notion.site/guide-0123456789abcdef0123456789abcdef'}
    assert.equal(discordWebPorts(configured).notionUrl,undefined)
    assert.equal(discordWebPorts({...configured,REGULAR27_WELCOME_GUIDE_REVIEWED:'true'}).notionUrl,configured.REGULAR27_WELCOME_NOTION_URL)
  })
  it('유효한 전용 세션에서만 학생카드 상태를 보여 주고 중복 제출과 비공개 정보 노출을 막는다',async()=>{
    const notionUrl='https://example.notion.site/guide-0123456789abcdef0123456789abcdef'
    const cardUrl='https://forms.gle/Testing12345'
    Object.assign(ports,{followup:true,notionUrl:notionUrl+'?source=copy_link',cardUrl})
    const {view,cookie}=await open()
    assert.equal(view.notionUrl,notionUrl)
    assert.deepEqual(view.card,{status:'waiting',shipping:'pickup'})
    assert.ok(!view.cardUrl)
    await db.query("INSERT INTO regular27.card_checks(registration_id,status,shipping) VALUES($1,'missing','pickup')",[registration.id])
    assert.equal((await status(cookie)).cardUrl,cardUrl)
    ports.cardUrl='https://docs.google.com/forms/d/fake/edit'
    assert.ok(!(await status(cookie)).cardUrl)
    ports.cardUrl=cardUrl
    await db.query("UPDATE regular27.card_checks SET status='review',reason='identity'")
    const review=await status(cookie)
    assert.deepEqual(review.card,{status:'review',shipping:'pickup'})
    assert.ok(!review.cardUrl&&!JSON.stringify(review).includes('identity'))
    await db.query("UPDATE regular27.card_checks SET status='submitted',reason=NULL")
    assert.ok(!(await status(cookie)).cardUrl)
    await issueDiscord(db,registration.id,registration.studentKey,true)
    await post({action:'status'},cookie,401)
  })
  async function start(session) {
    const {view,cookie}=await post({action:'login'},session)
    const url=new URL(view.url)
    const query=Object.fromEntries(url.searchParams)
    const verifier=cookie.split('=')[1]
    assert.equal(url.origin+url.pathname,issuer+'/oauth2/authorize')
    assert.deepEqual(query,{
      response_type:'code',client_id:env.REGULAR27_DISCORD_CLIENT_ID,scope:'identify',prompt:'consent',
      redirect_uri:route+'/callback',code_challenge_method:'S256',code_challenge:hash(verifier),state:query.state,
    })
    assert.match(query.state,/^[\w-]{43}$/)
    assert.ok(!url.href.includes(verifier) && !url.href.includes(session.split('=')[1]))
    return {session,verifier,cookie:session+'; '+cookie,state:query.state}
  }
  async function callback(login,result='',params={code:'fixture-code'}) {
    const query=new URLSearchParams({state:login.state,iss:issuer,...params})
    const response=await discordCallback(new Request(route+'/callback?'+query,{headers:{cookie:login.cookie}}),ports)
    assert.equal(response.status,303)
    assert.equal(response.headers.get('location'),'/regular/discord'+(result?'?auth='+result:''))
    assert.equal(response.headers.get('referrer-policy'),'no-referrer')
    assert.match(response.headers.get('cache-control'),/no-store/)
    assert.equal(await response.text(),'')
    return response
  }

  it('기본 비활성, 설정 누락, 명단 불일치, 외부 출처와 잘못된 요청을 거부한다',async()=>{
    assert.equal(discordWebPorts({}).enabled,false)
    const data={action:'open',token}
    const valid=ports
    for (const override of [{enabled:false},{clientSecret:''},{clientId:''},{origin:'http://example.test'},{sheetId:'other'}]) {
      ports={...valid,...override}
      await post(data,'',404)
    }
    ports=valid
    await post(data,'',403,{Origin:'https://other.example.test'})
    await post(data,'',403,{'Sec-Fetch-Site':'cross-site'})
    await post(data,'',415,{'Content-Type':'text/plain'})
    await post({...data,override:'x'.repeat(1024)},'',413)
    await post({...data,userId:user.id},'',400)
    await post({action:'login'},'',401)
    assert.equal((await db.query('SELECT * FROM regular27.discord_sessions')).rows.length,0)
    assert.equal(calls.length,0)
  })

  it('운영진 로그인 검수는 복귀에 성공해도 학생 확정과 입장 확인을 거부한다',async()=>{
    assert.equal(ports.loginOnly,false)
    ports.loginOnly=discordWebPorts({...env,REGULAR27_DISCORD_LOGIN_ONLY:'true'}).loginOnly
    const {cookie:session}=await open()
    await callback(await start(session))
    const shown=await status(session)
    assert.equal(shown.status,'confirm')
    assert.deepEqual(shown.account,user)
    await post({action:'confirm',userId:user.id,confirmation:shown.confirmation},session,403)
    await post({action:'check'},session,403)
    assert.equal((await link()).discord_id,null)
    assert.equal((await link()).state,'issued')
    assert.equal(calls.length,3)
  })

  it('계정과 반을 명시적으로 확인해야만 연결하고, 처리 중 재조회와 입장 확인을 구분한다',async()=>{
    const {cookie:session,view}=await open()
    assert.deepEqual(view,{classLabel:registration.classLabel,lms:'pending',status:'login'})
    assert.equal(calls.length,0)
    const login=await start(session)
    assert.match((await callback(login)).headers.get('set-cookie'),/Max-Age=0/)
    assert.deepEqual(calls.map(c=>c.url),['/api/oauth2/token','/api/v10/users/@me','/api/oauth2/token/revoke'].map(x=>issuer+x))
    const [exchange,me,revoke]=calls
    assert.ok(calls.every(c=>c.cache==='no-store' && c.redirect==='error' && c.signal instanceof AbortSignal))
    assert.equal(exchange.method,'POST')
    assert.equal(exchange.headers['Content-Type'],'application/x-www-form-urlencoded')
    assert.equal(exchange.headers.Authorization,'Basic '+Buffer.from(env.REGULAR27_DISCORD_CLIENT_ID+':fixture-secret').toString('base64'))
    assert.deepEqual(Object.fromEntries(exchange.body),{grant_type:'authorization_code',code:'fixture-code',
      code_verifier:login.verifier,redirect_uri:route+'/callback'})
    assert.equal(me.headers.Authorization,'Bearer fixture-access')
    assert.equal(revoke.body.get('token'),'fixture-access')
    assert.equal((await link()).discord_id,null)
    const shown=await status(session)
    assert.equal(shown.status,'confirm')
    assert.deepEqual(shown.account,user)
    assert.equal(shown.classLabel,registration.classLabel)
    const confirm={action:'confirm',userId:user.id,confirmation:shown.confirmation}
    await post({action:'confirm',userId:user.id},session,400)
    await post({...confirm,userId:'991234567890123458'},session,409)
    await post({...confirm,confirmation:'x'.repeat(43)},session,409)
    await post(confirm,session,403,{Origin:'null'})
    assert.equal((await link()).discord_id,null)
    assert.equal((await post(confirm,session)).view.status,'checking')
    await post(confirm,session,409)
    await post({action:'open',token},'',401)
    await post({action:'login'},session,409)
    assert.equal((await status(session)).status,'checking')
    assert.equal((await link()).last_check,null)
    await post({action:'check'},session)
    await post({action:'check'},session,429)
    assert.equal((await link()).discord_id,user.id)
    assert.equal(calls.length,3)
    const stored=JSON.stringify((await db.query('SELECT * FROM regular27.discord_sessions')).rows)
    for (const value of [token,session.split('=')[1],login.state,login.verifier,'fixture-access','fixture-refresh'])
      assert.ok(!stored.includes(value))
  })

  it('다른 브라우저, 만료된 요청, 취소 및 콜백 재사용은 인증 코드를 교환하지 않는다',async()=>{
    const {cookie:session}=await open()
    const login=await start(session)
    await callback({...login,cookie:session},'failed')
    await callback({...login,cookie:login.cookie.replace(session,(await open()).cookie)},'failed')
    await callback({...login,cookie:login.cookie+'; '+session},'failed')
    await callback(login,'cancelled',{error:'access_denied'})
    await callback(login,'failed')
    await callback(await start(session),'failed',{iss:'https://other.example.test',code:'fixture-code'})
    const expired=await start(session)
    await db.exec("UPDATE regular27.discord_sessions SET oauth_until=now()-interval '1 second'")
    await callback(expired,'failed')
    assert.equal(calls.length,0)
    assert.equal((await status(session)).status,'login')
    const retry=await start(session)
    await callback(retry)
    await callback(retry,'failed')
    assert.equal(calls.length,3)
    assert.equal((await link()).discord_id,null)
  })

  it('다른 탭의 이전 로그인과 같은 계정의 다른 확인 화면을 거부한다',async()=>{
    const a=(await open()).cookie
    const old=await start(a),latest=await start(a)
    await callback(old,'failed')
    assert.equal(calls.length,0)
    await callback(latest)
    const first=await status(a)
    const b=(await open()).cookie
    await callback(await start(b))
    await post({action:'confirm',userId:user.id,confirmation:first.confirmation},b,409)
    assert.equal((await link()).discord_id,null)
    await callback(await start(b),'cancelled',{error:'access_denied'})
    assert.equal((await status(b)).status,'login')
  })

  it('응답 지연 중 새 로그인을 시작하면 이전 응답이 새 계정을 덮어쓰지 못한다',async()=>{
    const session=(await open()).cookie
    const old=await start(session)
    const fetch=ports.fetch
    let latest
    ports.fetch=async(url,options)=>{
      if (url.endsWith('/users/@me')) latest=await start(session)
      return fetch(url,options)
    }
    const expired=await callback(old,'failed')
    assert.ok(!latest.cookie.includes(expired.headers.get('set-cookie').split('=')[0]))
    assert.equal((await status(session)).status,'login')
    ports.fetch=fetch
    account={id:'991234567890123458',username:'new_student'}
    await callback(latest)
    assert.deepEqual((await status(session)).account,account)
  })

  it('링크 재발급 시 진행 중인 인증을 폐기하고 연결된 계정은 바꾸지 않는다',async()=>{
    const login=await start((await open()).cookie)
    const reissue=async()=>{ token=(await issueDiscord(db,registration.id,registration.studentKey,true)).token }
    await reissue()
    await callback(login,'failed')
    await post({action:'status'},login.session,401)
    assert.equal(calls.length,0)
    const session=(await open()).cookie
    await callback(await start(session))
    const confirm=async cookie=>post({action:'confirm',userId:user.id,confirmation:(await status(cookie)).confirmation},cookie)
    await confirm(session)
    const original=await link()
    await reissue()
    await post({action:'status'},session,401)
    const again=(await open()).cookie
    account={id:'991234567890123458',username:'other_user'}
    await callback(await start(again),'failed')
    assert.equal((await status(again)).status,'login')
    account=user
    await callback(await start(again))
    assert.equal((await confirm(again)).view.status,'checking')
    const restored=await link()
    assert.equal(restored.discord_id,user.id)
    assert.deepEqual(restored.bound_at,original.bound_at)
    assert.deepEqual(restored.next_try,original.next_try)
  })

  it('요청하지 않은 권한, 봇 및 시스템 계정과 잘못된 응답은 표시하거나 연결하지 않는다',async()=>{
    const {cookie:session}=await open()
    scope='identify guilds.join'
    await callback(await start(session),'failed')
    assert.ok(!calls.some(c=>c.url.endsWith('/users/@me')))
    scope='identify'
    for (const override of [{bot:true},{system:true},{id:1234},{username:''}]) {
      account={...user,...override}
      await callback(await start(session),'failed')
      assert.equal((await status(session)).status,'login')
    }
    ports.fetch=async()=>{throw Error('fixture-secret')}
    await callback(await start(session),'failed')
    assert.equal((await link()).discord_id,null)
  })
})

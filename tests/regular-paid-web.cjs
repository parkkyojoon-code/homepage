/* eslint-disable @typescript-eslint/no-require-imports -- Socket and loopback Docker build test. */
'use strict'
const assert=require('node:assert/strict')
const {once}=require('node:events')
const qa=require('../workers/regular/qa/first-payment.cjs')
const {runNextWelcome}=require('../.regular-build/lib/regular/welcome.js')
const {runNextReissue}=require('../.regular-build/lib/regular/discord-reissue.js')
const {verifyWelcomeWeb}=require('../.regular-build/lib/regular/welcome-readiness.js')
const {solapiAlimtalkProvider}=require('../.regular-build/lib/regular/alimtalk.js')
const domain='regular27-link-check-production.up.railway.app'
const origin='https://'+domain
const path='/api/regular/discord'
const notionUrl='https://example.notion.site/guide-0123456789abcdef0123456789abcdef'
const target={origin,notionUrl,sheetId:qa.sheet}
const clientId='100000000000000012'
const student={name:'가상학생',studentPhone:'01000000123'}
let stage='bootstrap'

async function checkCompactLink(){
  const html=await new Promise((resolve,reject)=>{
    require('node:http').get({host:'127.0.0.1',port:8080,path:'/d',headers:{host:domain},
      signal:AbortSignal.timeout(5000)},res=>{
      let s=''
      res.on('data',b=>{s+=b})
      res.on('end',()=>resolve({s,headers:res.headers,status:res.statusCode}))
    }).on('error',reject)
  })
  assert.equal(html.status,200)
  assert.equal(html.headers['referrer-policy'],'no-referrer')
  assert.match(html.headers['cache-control'],/no-store/)
  const [,nonce,code]=html.s.match(/<script nonce="([^"]+)">([^<]+)<\/script>/)
  assert.ok(html.headers['content-security-policy'].includes("'nonce-"+nonce+"'"))
  const token='a-_'.repeat(14)+'1'
  for(const hash of ['#'+token,'','#'+token+'a','#'+token.slice(1),'#link='+token]){
    let out
    require('node:vm').runInNewContext(code,{location:{hash,replace:v=>{out=v}}},{timeout:1000})
    assert.equal(out,'/regular/discord#link='+(hash==='#'+token?token:''))
  }
}

async function exercise(db,web) {
  stage='checkout'
  const pin={tenantId:'qa-academy',title:'[검수 전용] 오페론',lectureId:'101',first:'201',second:'202'}
  const lessons=[{id:pin.first,name:'1~4주'},{id:pin.second,name:'5~8주'}]
  const catalog={tenantId:pin.tenantId,lectures:[{id:pin.lectureId,name:pin.title,opened:true,lessons}]}
  await qa.initialize(db,catalog,pin)
  const {revision}=await qa.inspect(db,catalog,pin)
  await qa.apply(db,catalog,pin,{...student,revision})
  const {rows:[scope]}=await db.query('SELECT id AS "registrationId",student_key AS "studentKey" FROM regular27.registrations')
  let paid=false,bills=0
  const payment={accountId:'qa',async send(){bills++;return 'SENT'},
    async read(billId){return {billId,amountWon:1200,state:paid?'F':'W',paidAt:paid?new Date().toISOString():undefined}}}
  const step=cmd=>qa.payment(db,catalog,pin,cmd,{...student,registrationId:scope.registrationId},payment)
  const poll=async()=>{
    await db.query('UPDATE regular27.bills SET next_check=now() WHERE registration_id=$1',[scope.registrationId])
    return step('poll-one')
  }
  const tokens=[]
  const provider=solapiAlimtalkProvider({...target,apiKey:'fixture',apiSecret:'fixture',pfId:'fixture',
    templates:{online:'qa-online',offline:'qa-offline',reissue:'qa-reissue'},async fetcher(url,init){
      assert.equal(url,'https://api.solapi.com/messages/v4/send-many/detail')
      const {messages}=JSON.parse(init.body)
      assert.equal(messages.length,1)
      const [{type,to,kakaoOptions:kakao,customFields}]=messages
      assert.deepEqual([type,to,kakao.templateId,kakao.disableSms],
        ['ATA',student.studentPhone,tokens.length?'qa-reissue':'qa-online',true])
      const link=new URL('https://'+kakao.variables['#{연결주소}'])
      assert.equal(link.origin+link.pathname+link.search,origin+'/d')
      assert.equal(link.href.length,100)
      const token=link.hash.slice(1)
      assert.ok(token && !tokens.includes(token))
      tokens.push(token)
      return Response.json({groupInfo:{count:{registeredSuccess:1,registeredFailed:0}},
        messageList:[{messageId:'fixture'+tokens.length,statusCode:'2000',customFields}]})
    }})
  const welcome=()=>runNextWelcome(db,provider,target,scope,web)
  const post=(body,cookie='',suffix='')=>web(origin+path+suffix,{method:'POST',
    headers:{origin,'content-type':'application/json',cookie},body:JSON.stringify(body)})
  stage='unpaid'
  assert.equal(await step('send-one'),'sent')
  assert.equal(await step('send-one'),'empty')
  assert.equal(bills,1)
  assert.equal(await poll(),'waiting')
  assert.equal(await welcome(),'empty')
  assert.equal(tokens.length,0)
  stage='paid'
  paid=true
  assert.equal(await poll(),'paid')
  stage='web-readiness'
  await verifyWelcomeWeb(db,target,web,true)
  await assert.rejects(verifyWelcomeWeb(db,{...target,notionUrl:notionUrl.replace('guide-','other-')},web,true))
  stage='welcome'
  assert.equal(await welcome(),'accepted')
  assert.equal(await welcome(),'empty')
  assert.equal(tokens.length,1)
  async function login(token){
    const res=await post({action:'open',token})
    assert.equal(res.status,200)
    const session=res.headers.get('set-cookie')
    assert.ok(session?.includes('HttpOnly') && session.includes('Secure'))
    const cookie=session.split(';')[0]
    const response=await post({action:'login'},cookie)
    assert.equal(response.status,200)
    const auth=new URL((await response.json()).url)
    assert.equal(auth.origin+auth.pathname,'https://discord.com/oauth2/authorize')
    for(const [key,value] of Object.entries({client_id:clientId,scope:'identify',code_challenge_method:'S256',
      redirect_uri:origin+path+'/callback'})) assert.equal(auth.searchParams.get(key),value)
    assert.ok(auth.searchParams.get('state') && auth.searchParams.get('code_challenge'))
    assert.equal((await post({action:'check'},cookie)).status,403)
    return cookie
  }
  stage='initial-login'
  const first=await login(tokens[0])
  stage='reissue'
  for(let i=0;i<2;i++) assert.equal((await post(student,'','/reissue')).status,202)
  assert.equal(await runNextReissue(db,provider,target),'accepted')
  assert.equal(await runNextReissue(db,provider,target),'empty')
  assert.equal(tokens.length,2)
  stage='replacement-login'
  await login(tokens[1])
  assert.equal((await post({action:'status'},first)).status,401)
  assert.equal((await post({action:'open',token:tokens[0]})).status,401)
  const {rows:[result]}=await db.query("SELECT count(*)::int AS bound FROM regular27.discord_links WHERE discord_id IS NOT NULL OR state<>'issued'")
  assert.equal(result.bound,0)
}

async function main(){
  // Railway rejects RUN --network. Restrict the test process to the disposable
  // PostgreSQL socket and the one local HTTP listener, even on a connected builder.
  const {Socket}=require('node:net')
  const connect=Socket.prototype.connect
  Socket.prototype.connect=function(...args){
    const address=Array.isArray(args[0])?args[0][0]:args[0]
    const local=address==='/tmp/.s.PGSQL.5432' || address?.path==='/tmp/.s.PGSQL.5432' ||
      (address?.host==='127.0.0.1' && Number(address.port)===8080)
    if(!local) throw Error('PAID_WEB_UNEXPECTED_CONNECT')
    return connect.apply(this,args)
  }
  globalThis.fetch=async()=>{throw Error('PAID_WEB_UNEXPECTED_FETCH')}
  const {prepareWebEnvironment,listen,localRequest}=require('../workers/regular/link-check/server.cjs')
  const {Client}=require('pg')
  const db=new Client({host:'/tmp',port:5432,database:'regular27_link_check',user:'postgres',ssl:false,connectionTimeoutMillis:5000})
  await db.connect()
  let server
  try{
    const {rows:[identity]}=await db.query("SELECT current_database() AS name,inet_client_addr() AS remote,current_setting('listen_addresses') AS hosts")
    assert.deepEqual(identity,{name:'regular27_link_check',remote:null,hosts:''})
    Object.assign(process.env,{RAILWAY_SERVICE_NAME:'regular27-link-check',RAILWAY_PUBLIC_DOMAIN:domain,PORT:'8080',
      REGULAR27_DISCORD_CLIENT_ID:clientId,REGULAR27_DISCORD_CLIENT_SECRET:'fixture',
      REGULAR27_WELCOME_GUIDE_REVIEWED:'true',REGULAR27_WELCOME_NOTION_URL:notionUrl,REGULAR27_CARD_URL:'https://forms.gle/Testing12345'})
    prepareWebEnvironment(process.env)
    // Point only this disposable build at the online fixture's roster.
    process.env.REGULAR27_SHEET_ID=qa.sheet
    server=await listen()
    if(!server.listening)await once(server,'listening')
    stage='compact-link'
    await checkCompactLink()
    await exercise({query:db.query.bind(db),exec:sql=>db.query(sql)},localRequest(domain,8080))
    console.log('PAID_WEB_VERIFIED')
  }finally{
    server?.close()
    await db.end()
  }
}
if(require.main===module)main().then(()=>process.exit(0),()=>{console.error('PAID_WEB_FAILED',stage);process.exit(1)})
module.exports={exercise,target,clientId}

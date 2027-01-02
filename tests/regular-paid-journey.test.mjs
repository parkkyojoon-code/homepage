import test from 'node:test'
import assert from 'node:assert/strict'
import qa from '../workers/regular/qa/first-payment.cjs'
import {cardFixture} from '../workers/regular/qa/cards-fixture.cjs'
import {run as followup} from '../scripts/regular-followup.cjs'
import {fixture,target} from '../.regular-build/tests/regular-fixture.js'
import {runNextLms} from '../.regular-build/lib/regular/lms.js'
import {runNextWelcome} from '../.regular-build/lib/regular/welcome.js'
import {solapiAlimtalkProvider} from '../.regular-build/lib/regular/alimtalk.js'
import {discordCallback,discordStudent} from '../.regular-build/lib/regular/discord-http.js'
import {runNextDiscord} from '../.regular-build/lib/regular/discord-worker.js'
import {syncOne} from '../.regular-build/lib/regular/worker.js'

const pin={tenantId:'qa-academy',title:'[검수 전용] 오페론',lectureId:'101',first:'201',second:'202'}
const lessons=[{id:pin.first,name:'1~4주'},{id:pin.second,name:'5~8주'}]
const catalog={tenantId:pin.tenantId,lectures:[{id:pin.lectureId,name:pin.title,opened:true,lessons}]}
const student={name:'가상학생',studentPhone:'01000000123'}
const origin='https://regular27-link-check-production.up.railway.app'
const notionUrl='https://example.notion.site/guide-0123456789abcdef0123456789abcdef'
const id=n=>'1000000000000000'+String(n).padStart(2,'0')
const account={id:id(10),username:'fixture_student'}

// The QA container has no network, no provider credentials and its own socket.
// Never accept an externally supplied connection string or database name.
async function isolatedDatabase(t){
  if(process.env.REGULAR27_QA_SOCKET==='paid'){
    assert.equal(process.env.RAILWAY_SERVICE_NAME,'regular27-cards-check')
    const {default:pg}=await import('pg')
    const db=new pg.Client({host:'/tmp',port:5432,user:'postgres',database:'regular27_paid_qa',ssl:false})
    await db.connect()
    t.after(()=>db.end())
    const {rows:[identity]}=await db.query('SELECT current_database() AS name,inet_server_addr() AS remote')
    assert.deepEqual(identity,{name:'regular27_paid_qa',remote:null})
    return {query:db.query.bind(db),exec:sql=>db.query(sql)}
  }
  const {PGlite}=await import('@electric-sql/pglite')
  const db=new PGlite()
  t.after(()=>db.close())
  return db
}

test('오페론 1,200원 검수용 한 건으로 결제부터 알림톡 링크, 디스코드 입장, 배송지까지 연결한다',async t=>{
  // Use the operator's single-order guard with a fresh, disposable DB. No deployed service or credentials.
  const db=await isolatedDatabase(t)
  await qa.initialize(db,catalog,pin)
  t.mock.method(globalThis,'fetch',()=>assert.fail('Unexpected network request'))
  // Payment and card fixtures share a fixed calendar. PostgreSQL has its own clock.
  const fixtureTime=Date.parse('2027-03-01T00:30:00+09:00')
  t.mock.timers.enable({apis:['Date'],now:fixtureTime})
  const {revision}=await qa.inspect(db,catalog,pin)
  const form={...student,revision}
  await qa.apply(db,catalog,pin,form)
  await assert.rejects(qa.apply(db,catalog,pin,form),/PAYMENT_QA_SCOPE/)
  const {rows:[scope]}=await db.query('SELECT id AS "registrationId",student_key AS "studentKey" FROM regular27.registrations')
  const approved={...student,registrationId:scope.registrationId}
  const bills=[],profiles=[],opened=[]
  let paid=false
  const payment={accountId:'qa',async send(bill){bills.push(bill);return 'SENT'},
    async read(billId){return {billId,amountWon:1200,state:paid?'F':'W',paidAt:paid?'2027-02-25T00:05:00+09:00':undefined}}}
  const send=()=>qa.payment(db,catalog,pin,'send-one',approved,payment)
  const poll=async()=>{
    await db.query("UPDATE regular27.bills SET next_check=now(),reserved_at='2027-02-25T00:01:00+09:00' WHERE registration_id=$1",[scope.registrationId])
    return qa.payment(db,catalog,pin,'poll-one',approved,payment)
  }
  await assert.rejects(qa.payment(db,catalog,pin,'send-one',{...approved,studentPhone:'01000000999'},payment),/PAYMENT_QA_SCOPE/)
  assert.equal(await send(),'sent')
  assert.equal(await send(),'empty')
  assert.equal(bills.length,1)
  assert.equal(bills[0].amountWon,1200)
  const api={me:async()=>({tenantId:pin.tenantId}),lectures:async()=>[{id:101,name:pin.title,opened:true,
    weeklyLectures:lessons.map(l=>({...l,id:Number(l.id)}))}],
    students:async phone=>profiles.filter(p=>p.studentPhoneNumber===phone),student:async n=>profiles.find(p=>p.id===n),
    async createStudent(s){
      profiles.push({id:8001,name:s.name,active:true,studentPhoneNumber:s.studentPhone,parentPhoneNumber:null,parentPhoneNumber2:null})
      return profiles.at(-1)
    },enroll:assert.fail}
  const access={isAvailable:()=>true,refreshSession:async()=>({refreshed:true}),ensureContentAccess:assert.fail,
    async ensureFirstLessonAccess(job){
      await job.beforeWrite()
      await job.recordEnrollment()
      const {lectureId,studentId,weeklyLectureId}=job
      opened.push([lectureId,studentId,weeklyLectureId])
      return {lectureId,studentId,weeklyLectureIds:[weeklyLectureId],verified:true}
    }}
  const grant=()=>runNextLms(db,{api,access,payment,tenantId:pin.tenantId},scope)

  const messages=[],oauth=[]
  const provider=solapiAlimtalkProvider({origin,notionUrl,apiKey:'fixture',apiSecret:'fixture',pfId:'fixture',
    templates:{online:'qa-online',offline:'qa-offline',reissue:'qa-reissue'},async fetcher(url,init){
      assert.equal(url,'https://api.solapi.com/messages/v4/send-many/detail')
      assert.equal(init.method,'POST')
      const {messages:batch}=JSON.parse(init.body)
      messages.push(...batch)
      return Response.json({groupInfo:{count:{registeredSuccess:1,registeredFailed:0}},
        messageList:[{messageId:'fixture',statusCode:'2000',customFields:batch[0].customFields}]})
    }})
  const ports={enabled:true,followup:true,origin,notionUrl,cardUrl:'https://forms.gle/Testing12345',
    sheetId:qa.sheet,clientId:id(12),clientSecret:'fixture',run:fn=>fn(db),
    async fetch(url){
      const path=new URL(url).pathname
      oauth.push(path)
      if(path==='/api/oauth2/token')return Response.json({access_token:'fixture',token_type:'Bearer',scope:'identify'})
      if(path==='/api/v10/users/@me')return Response.json(account)
      if(path==='/api/oauth2/token/revoke')return new Response(null,{status:204})
      throw Error('Unexpected OAuth route')
    }}
  const welcome=()=>runNextWelcome(db,provider,ports,scope,(url,init)=>discordStudent(new Request(url,init),ports))
  assert.equal(await poll(),'waiting')
  assert.equal(await grant(),'empty')
  assert.equal(await welcome(),'empty')
  paid=true
  assert.equal(await poll(),'paid')
  assert.equal(await grant(),'done')
  assert.equal(await grant(),'empty')
  assert.equal(profiles.length,1)
  assert.deepEqual(opened,[[101,8001,201]])
  // The invitation must be valid both in the provider and in the database.
  const {rows:[clock]}=await db.query('SELECT now() AS current_time_qa')
  t.mock.timers.setTime(new Date(clock.current_time_qa).getTime())
  assert.equal(await welcome(),'accepted')
  assert.equal(await welcome(),'empty')
  assert.equal(messages.length,1)
  const [{type,to,kakaoOptions:kakao}]=messages
  assert.deepEqual([type,to,kakao.templateId,kakao.disableSms],['ATA',student.studentPhone,'qa-online',true])
  const link=new URL('https://'+kakao.variables['#{연결주소}'])
  assert.equal(link.origin+link.pathname+link.search,origin+'/d')
  assert.equal(link.href.length,100)
  assert.equal('https://'+kakao.variables['#{안내주소}'],notionUrl)
  assert.equal(kakao.variables['#{수강주소}'],'parkkyojoon.daechion.com')
  const token=link.hash.slice(1)
  const endpoint=origin+'/api/regular/discord'
  const cookies=[]
  async function post(action,fields={}){
    const r=await discordStudent(new Request(endpoint,{method:'POST',headers:{
      origin,'Content-Type':'application/json',cookie:cookies.join('; ')},body:JSON.stringify({action,...fields})}),ports)
    assert.equal(r.status,200,action)
    if(r.headers.has('set-cookie'))cookies.push(r.headers.get('set-cookie').split(';')[0])
    return r.json()
  }
  await post('open',{token})
  const auth=new URL((await post('login')).url)
  const query=new URLSearchParams({state:auth.searchParams.get('state'),iss:'https://discord.com',code:'qa-code'})
  const callback=()=>discordCallback(new Request(endpoint+'/callback?'+query,{headers:{cookie:cookies.join('; ')}}),ports)
  assert.equal((await callback()).headers.get('location'),'/regular/discord')
  assert.equal((await callback()).headers.get('location'),'/regular/discord?auth=failed')
  assert.deepEqual(oauth,['/api/oauth2/token','/api/v10/users/@me','/api/oauth2/token/revoke'])
  const status=()=>post('status')
  const pending=await status()
  assert.equal(pending.account.id,account.id)
  const config={guildId:id(1),botId:id(2),entryChannelId:id(3),categoryId:id(4),coachRoleId:id(5),
    ascenderRoleId:id(6),protectedUserIds:[id(7)],classes:{online:{roleId:id(8),label:'온라인'}}}
  let membership='absent'
  const writes=[]
  const bot={member:async()=>membership,planRoom:async(_target,ids)=>ids[0],findRoom:async()=>null,
    async invite(who){writes.push(['invite',who]);return {code:'fixture',createdAt:new Date().toISOString(),expiresAt:new Date(Date.now()+600000).toISOString()}},
    async addRole(who,role){writes.push(['role',who,role]);membership='assigned'},
    async createRoom(room){writes.push(['room',room.userId,room.marker]);return id(11)},
    verifyRoom:async(room,roomId)=>roomId===id(11)&&room.userId===account.id}
  const connect=()=>runNextDiscord(db,config,()=>bot,{...scope,discordId:account.id})
  assert.equal(await connect(),'empty')
  await post('confirm',{userId:account.id,confirmation:pending.confirmation})
  assert.equal(await connect(),'invite')
  assert.equal((await status()).inviteUrl,'https://discord.gg/fixture')
  membership='member'
  await post('check')
  assert.equal(await connect(),'ready')
  assert.equal(await connect(),'empty')
  assert.deepEqual(writes,[['invite',account.id],['role',account.id,id(8)],['room',account.id,'regular27:'+scope.registrationId]])
  const ready=await status()
  assert.equal(ready.roomUrl,'https://discord.com/channels/'+config.guildId+'/'+id(11))
  assert.equal(ready.lms,'done')
  t.mock.timers.setTime(fixtureTime)
  const cards=cardFixture()
  const {rows:[{name}]}=await db.query('SELECT current_database() AS name')
  const syncCards=()=>followup(['cards','once',name],{REGULAR27_DATABASE_NAME:name,REGULAR27_SHEET_ID:qa.sheet,
    REGULAR27_CARD_ENABLED:'true',REGULAR27_CARD_CONFIG:JSON.stringify(cards.config)},{withClient:ports.run,api:cards.api})
  await syncCards()
  assert.equal((await status()).cardUrl,ports.cardUrl)
  cards.submit(student,'온라인',true)
  await syncCards()
  assert.deepEqual((await status()).card,{status:'submitted',shipping:'provided'})

  // The operator DB is constrained to its own dummy file. Route only that file to in-memory grids.
  const f=fixture(2)
  const sheet={async call(method,path,body){
    assert.ok(path.startsWith('/spreadsheets/'+qa.sheet))
    const data=await f.api.call(method,path.replace(qa.sheet,target.spreadsheetId),body)
    return {...data,spreadsheetId:qa.sheet}
  }}
  await db.query('UPDATE regular27.intake SET master_gid=$1,january_gid=$2 WHERE singleton',[target.masterGid,target.monthGid])
  const targets=Object.fromEntries([1,2].map(i=>['2027-0'+i,{...target,spreadsheetId:qa.sheet,monthGid:target.monthGid+i-1}]))
  assert.equal(await syncOne(db,sheet,targets),'synced')
  assert.equal(await syncOne(db,sheet,targets),'empty')
  assert.equal(f.all.length,2)
  assert.equal(f.months[1].length,2)
  assert.deepEqual(f.months[1][1].slice(0,2),[scope.studentKey,student.name])
  assert.equal(f.months[1][1][6],'확인')
  assert.equal((await qa.inspect(db,catalog,pin)).bills,1)
})

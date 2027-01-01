/* eslint-disable @typescript-eslint/no-require-imports -- Private container entry point. */
'use strict'
// One disposable, private Railway job. Never take a DSN, a payment provider
// or persistent credentials from the application environment.
const fs = require('node:fs')
const assert = require('node:assert/strict')
const {randomUUID} = require('node:crypto')
const {setTimeout:sleep} = require('node:timers/promises')
const {fixture,target} = require('../../../.regular-build/tests/regular-fixture.js')
const {seedJanuary} = require('../../../.regular-build/lib/regular/worker.js')
const {makeOperon} = require('../../../.regular-build/lib/regular/operon.js')
const {adminBoard,confirmOnsite,previewWeb,registerWeb} = require('../../../.regular-build/lib/regular/ledger.js')
const {sendNextBill,pollNextPayment} = require('../../../.regular-build/lib/regular/billing.js')
const {run} = require('../../../scripts/regular-followup.cjs')
const {cardConfig} = require('../../../.regular-build/lib/regular/card-reader.js')
const {regularAdmin} = require('../../../.regular-build/lib/regular/admin-http.js')
const {discordStudent} = require('../../../.regular-build/lib/regular/discord-http.js')
const {requestReissueHttp} = require('../../../.regular-build/lib/regular/recovery-http.js')
const {runNextWelcome} = require('../../../.regular-build/lib/regular/welcome.js')
const {syncCards} = require('../../../.regular-build/lib/regular/cards.js')
const dbName = 'regular27_qa'
const origin = 'https://regular.example.test'
const migrations = ['001_initial','002_billing','003_lms','004_discord','005_welcome','006_recovery']
let phase = 'boot'

function getOnly(file,token) {
  const base = '/spreadsheets/'+file+'?'
  return {async call(method,path,body) {
    if (method!=='GET'||body!==undefined||!path.startsWith(base)) throw Error('target')
    const res=await fetch('https://sheets.googleapis.com/v4'+path,{
      method:'GET', redirect:'error',signal:AbortSignal.timeout(15000),
      headers:{Authorization:'Bearer '+token},
    })
    if (!res.ok) throw Error('read')
    return res.json()
  }}
}

// Use the real dispatch reservation and student endpoint, but no live sender,
// real OAuth client or HTTP requests. Each student keeps a separate cookie.
function mockWelcome(db) {
  const settings={origin,sheetId:target.spreadsheetId,
    notionUrl:'https://example.notion.site/guide-0123456789abcdef0123456789abcdef'}
  const ports={...settings,enabled:true,followup:true,cardUrl:'https://forms.gle/Testing12345',
    clientId:'100000000000000001',clientSecret:'fixture',run:fn=>fn(db),
    fetch:async()=>{throw Error('unexpected network')}}
  const outbox=[]
  const next=()=>runNextWelcome(db,{async send(message) {
    outbox.push(message)
    return {accepted:true,messageId:'fixture-'+outbox.length}
  }},settings,{from:'2001-01-01T00:00:00Z'},(url,init)=>discordStudent(new Request(url,init),ports))
  async function empty() {
    const count=outbox.length
    assert.equal(await next(),'empty')
    assert.equal(outbox.length,count)
  }
  async function open(phone,online) {
    const count=outbox.length
    assert.equal(await next(),'accepted')
    assert.equal(outbox.length,count+1)
    const message=outbox[count]
    assert.ok(message.phone===phone)
    assert.ok(message.text.includes(online?'교재 배송지':'수업 현장'))
    const urls=message.text.match(/https?:\/\/\S+/g)??[]
    assert.equal(urls.length,2)
    assert.ok(urls.includes(settings.notionUrl))
    const link=new URL(urls.find(url=>url!==settings.notionUrl))
    assert.ok(link.origin+link.pathname+link.search===origin+'/regular/discord')
    assert.ok(/^#link=[A-Za-z0-9_-]{43}$/.test(link.hash))
    const token=link.hash.slice(6)
    let cookie
    async function post(body) {
      const response=await discordStudent(new Request(origin+'/api/regular/discord',{
        method:'POST',headers:{origin,'Content-Type':'application/json',...(cookie?{cookie}:{})},
        body:JSON.stringify(body),
      }),ports)
      assert.equal(response.status,200)
      assert.match(response.headers.get('cache-control')??'',/no-store/)
      if (body.action==='open') {
        const set=response.headers.get('set-cookie')??''
        assert.ok(/^__Host-regular27_discord=[\w-]{43};/.test(set) && set.includes('HttpOnly; Secure'))
        cookie=set.split(';')[0]
      }
      const view=await response.json()
      const serialized=JSON.stringify(view)
      assert.ok(!/010[ -]?\d{4}[ -]?\d{4}|phone|guardian|address|receiptId/i.test(serialized))
      assert.ok(!serialized.includes(token) && !serialized.includes(cookie.split('=')[1]))
      assert.equal(view.status,'login')
      assert.equal(view.notionUrl,settings.notionUrl)
      assert.equal(view.cardUrl,view.card.status==='missing'?ports.cardUrl:undefined)
      return view
    }
    const initial=await post({action:'open',token})
    assert.equal(initial.lms,'pending')
    assert.deepEqual(initial.card,{status:'waiting',shipping:online?'pending':'pickup'})
    await empty()
    return ()=>post({action:'status'})
  }
  async function reissue(student,expectedDb) {
    const recovery={...ports,recovery:true,reissue:true}
    const sent=[]
    const send=()=>run(['reissue','once',expectedDb],{
      REGULAR27_SHEET_ID:settings.sheetId,REGULAR27_ORIGIN:origin,REGULAR27_DATABASE_NAME:expectedDb,
      REGULAR27_WELCOME_NOTION_URL:settings.notionUrl,REGULAR27_WELCOME_GUIDE_REVIEWED:'true',
      REGULAR27_DISCORD_REISSUE_ENABLED:'true',
    },{
      withClient:fn=>fn(db),fetch:(url,init)=>discordStudent(new Request(url,init),recovery),
      provider:{async send(msg){sent.push(msg);return {accepted:true,messageId:'fixture-reissue'}}},
    })
    const post=(path,body)=>new Request(origin+'/api/regular/discord'+path,{
      method:'POST',headers:{origin,'Content-Type':'application/json'},body:JSON.stringify(body),
    })
    for (let n=0;n<2;n++) {
      const result=await requestReissueHttp(post('/reissue',{name:student.name,studentPhone:student.studentPhone}),recovery)
      assert.equal(result.status,202)
      assert.deepEqual(await result.json(),{ok:true})
    }
    assert.equal((await send()).reissue,'accepted')
    assert.equal((await send()).reissue,'empty')
    assert.equal(sent.length,1)
    assert.ok(sent[0].phone===student.studentPhone)
    const token=sent[0].text.match(/#link=([\w-]{43})/)[1]
    const opened=await discordStudent(post('',{action:'open',token}),recovery)
    assert.equal(opened.status,200)
    assert.equal((await opened.json()).card.status,'submitted')
    const resume=await discordStudent(post('',{action:'resume'}),recovery)
    assert.equal(resume.status,200)
    assert.ok(new URL((await resume.json()).url).searchParams.get('state').startsWith('r.'))
  }
  return {open,empty,reissue}
}

async function exercise(db,source,api,expectedDb=dbName,watchSubmission=false) {
  if (watchSubmission && !source) throw Error('missing source')
  phase = 'migrations'
  for (const file of migrations) {
    const sql = fs.readFileSync(__dirname+'/../../../db/regular/'+file+'.sql','utf8')
    if (db.exec) await db.exec(sql)
    else await db.query(sql)
  }
  phase = 'roster'
  const f=fixture()
  for(let i=1;i<=7;i++) {
    f.all.push(['R27-00'+i,'검수 명단 '+i,'0100000000'+i,'','2027년 1월'])
    f.month.push(['R27-00'+i,'검수 명단 '+i])
  }
  assert.equal((await seedJanuary(db,f.api,target)).imported,7)
  const welcome=mockWelcome(db)
  await welcome.empty()
  phase = 'registrations'
  const offer=makeOperon({onlineTuition:10000,offlineTuition:20000,textbookFee:1000,lectureId:'10',lessonId:'20',
    offlineLectureIds:['10'],classes:[{classId:'sat',campus:'검수관',schedule:'토요일 오전'}]},
    {tenantId:'fixture',lectures:[{id:'10',name:'검수',opened:true,lessons:[{id:'20',name:'1~4주'}]}]},true)
  await db.query('UPDATE regular27.intake SET offer=$1',[JSON.stringify(offer)])
  const {classes}=await adminBoard(db)
  const onsiteStudent={name:'가상검수현장',studentPhone:'01000001111',guardianPhone:'01000003333'}
  const {registration}=await confirmOnsite(db,randomUUID(),{
    student:onsiteStudent,classId:classes[0].classId,
    evidence:{kind:'roster',reference:'검수 명단'},checkedBy:'QA'})
  phase='onsite-welcome'
  const onsiteStatus=await welcome.open(onsiteStudent.studentPhone,false)
  phase='web-payment'
  const input={student:{name:'가상검수온라인',studentPhone:'01000002222',guardianPhone:null},
    classId:'online',payerPhone:'01000004444'}
  const {snapshot}=await previewWeb(db,input)
  const {id}=await registerWeb(db,randomUUID(),input,snapshot,{productId:offer.productId,version:offer.revision,agreed:true})
  let bill
  const mock={accountId:'fixture',async send(b){bill=b;return 'SENT'},async read(){
    return {state:'F',billId:bill.billId,amountWon:bill.amountWon,paidAt:new Date().toISOString()}}}
  const selected={registrationId:id,studentKey:'R27-009'}
  assert.equal(await sendNextBill(db,mock,selected),'sent')
  assert.ok(bill.recipientPhone===input.payerPhone)
  await welcome.empty()
  await db.query('UPDATE regular27.bills SET next_check=now()')
  assert.equal(await pollNextPayment(db,mock,selected),'paid')
  phase='web-welcome'
  const onlineStatus=await welcome.open(input.student.studentPhone,true)
  const summary={mockWelcome:2,studentSessions:2,duplicateSends:0}
  const board=async()=>{
    const response=await regularAdmin(new Request(origin),{enabled:true,origin,discordSheet:target.spreadsheetId,
      followup:true,authed:async()=>true,run:fn=>fn(db)})
    assert.equal(response.status,200)
    const rows=(await response.json()).registrations
    assert.equal(rows.length,2)
    const views=[await onlineStatus(),await onsiteStatus()]
    return [selected,registration].map(({studentKey},index)=>{
      const row=rows.find(r=>r.studentKey===studentKey)
      assert.ok(row)
      if (studentKey===selected.studentKey) assert.equal(row.id,id)
      assert.equal(row.welcome.status,'accepted')
      assert.equal(row.discord.status,'issued')
      assert.equal(views[index].classLabel,row.classLabel)
      assert.equal(views[index].lms,row.lms.status)
      assert.deepEqual(views[index].card,{status:row.card.status,shipping:row.card.shipping})
      return row.card.status+'/'+row.card.shipping
    })
  }
  phase='card-status'
  assert.deepEqual(await board(),['waiting/pending','waiting/pickup'])
  const submitted=async()=>new Map([
    [registration.studentKey,{status:'submitted',shipping:'pickup',reason:null}],
    [selected.studentKey,{status:'submitted',shipping:'provided',reason:null}],
  ])
  await syncCards(db,target.spreadsheetId,submitted)
  assert.deepEqual(await board(),['submitted/provided','submitted/pickup'])
  await assert.rejects(syncCards(db,target.spreadsheetId,async()=>{throw Error('fixture')}),/CARD_SYNC_UNCONFIRMED/)
  assert.deepEqual(await board(),['waiting/pending','waiting/pickup'])
  if (!source) {
    await syncCards(db,target.spreadsheetId,async()=>new Map([
      [registration.studentKey,{status:'missing',shipping:'pickup',reason:null}],
      [selected.studentKey,{status:'missing',shipping:'pending',reason:null}],
    ]))
    assert.deepEqual(await board(),['missing/pending','missing/pickup'])
    await syncCards(db,target.spreadsheetId,async()=>new Map([
      [registration.studentKey,{status:'submitted',shipping:'pickup',reason:null}],
      [selected.studentKey,{status:'submitted',shipping:'incomplete',reason:null}],
    ]))
    assert.deepEqual(await board(),['submitted/incomplete','submitted/pickup'])
    await syncCards(db,target.spreadsheetId,submitted)
    assert.deepEqual(await board(),['submitted/provided','submitted/pickup'])
    await welcome.empty()
    phase='self-service'
    await welcome.reissue(input.student,expectedDb)
    return {source:'synthetic',...summary,cardQA:'passed',studentRecovery:true,mockReissue:1}
  }
  phase='sheet-connection'
  const env={REGULAR27_SHEET_ID:target.spreadsheetId,REGULAR27_DATABASE_NAME:expectedDb,
    REGULAR27_CARD_CONFIG:JSON.stringify(source),REGULAR27_CARD_ENABLED:'true'}
  const deps={api,withClient:fn=>fn(db)}
  const {cards}=await run(['cards','verify'],env,deps)
  assert.equal(cards.checkedColumns,10)
  phase='worker-db'
  assert.equal((await run(['cards','check',expectedDb],env,deps)).cards,'config_checked')
  assert.equal((await run(['cards','once',expectedDb],env,deps)).cards,'checked')
  assert.deepEqual(await board(),['missing/pending','missing/pickup'])
  if (watchSubmission) {
    // Observe the real worker on this same disposable DB. No writes to Sheets.
    phase='submission-watch'
    const stop=new AbortController()
    const deadline=Date.now()+600000
    let passes=0, consecutive=0
    await run(['cards','worker',expectedDb],{...env,REGULAR27_CARD_LOOP_ENABLED:'true'},{
      ...deps,signal:stop.signal,async pause(delay) {
        assert.equal(delay,120000)
        const [online,onsite]=await board()
        assert.equal(onsite,'missing/pickup')
        if (++passes===1) {
          assert.equal(online,'missing/pending')
          console.log(JSON.stringify({cardQA:'ready',online,onsite}))
        }
        if (online==='submitted/provided') {
          if (++consecutive===2) return stop.abort()
        } else {
          assert.equal(online,'missing/pending')
          assert.equal(consecutive,0)
        }
        assert.ok(Date.now()<deadline && passes<60)
        await sleep(10000)
      },
    })
    assert.equal(consecutive,2)
    const {cards:after}=await run(['cards','verify'],env,deps)
    assert.equal(after.prior,cards.prior)
    assert.equal(after.needsReview,cards.needsReview)
    assert.ok(after.current>cards.current)
    return {source:'read-only',...summary,...after,cardQA:'passed',online:'submitted/provided',
      onsite:'missing/pickup',passes,consecutive}
  }
  return {source:'read-only',...summary,checkedColumns:cards.checkedColumns,prior:cards.prior,current:cards.current,needsReview:cards.needsReview}
}

async function main() {
  const e=process.env
  if (e.RAILWAY_SERVICE_NAME!=='regular27-cards-check' ||
      e.DATABASE_URL||e.DAECHION_DATABASE_URL||e.REGULAR27_CARD_GOOGLE_CREDENTIALS ||
      Object.keys(e).some(k=>k.startsWith('REGULAR27_')&&k.endsWith('_ENABLED')&&e[k]==='true')) throw Error('target')
  phase='config'
  const raw=e.REGULAR27_QA_CARD_READ
  delete e.REGULAR27_QA_CARD_READ
  const data=raw?JSON.parse(raw):null
  const config=data?cardConfig(data.config):null
  if(raw&&(!config||data.roster===config.spreadsheetId||!data.roster||!data.token||
    !Number.isFinite(data.until)||data.until<=Date.now()||data.until>Date.now()+3700000)) throw Error('invalid')
  phase='database'
  const client = new (require('pg').Client)({host:'/tmp',user:'postgres',database:dbName,port:5432,
    connectionTimeoutMillis:5000,statement_timeout:30000})
  await client.connect()
  try {
    const row=(await client.query('SELECT current_database() AS db,inet_server_addr() AS remote')).rows[0]
    assert.equal(row.db,dbName)
    assert.equal(row.remote,null)
    const result=await exercise(client,config,config?getOnly(config.spreadsheetId,data.token):null,
      dbName,data?.watchSubmission===true)
    console.log(JSON.stringify({regular27:'ok',migrations:migrations.length,syntheticRoster:7,syntheticRegistrations:2,adminRecovery:true,...result}))
  } finally {await client.end()}
}
module.exports={exercise,getOnly}
if(require.main===module) main().catch(()=>{console.error('REGULAR_QA_FAILED '+phase);process.exitCode=1})

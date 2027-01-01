/* eslint-disable @typescript-eslint/no-require-imports -- Private container entry point. */
'use strict'
// One disposable, private Railway job. Never take a DSN, a payment provider
// or persistent credentials from the application environment.
const fs = require('node:fs')
const assert = require('node:assert/strict')
const {randomUUID} = require('node:crypto')
const {fixture,target} = require('../../../.regular-build/tests/regular-fixture.js')
const {seedJanuary} = require('../../../.regular-build/lib/regular/worker.js')
const {makeOperon} = require('../../../.regular-build/lib/regular/operon.js')
const {adminBoard,confirmOnsite,previewWeb,registerWeb} = require('../../../.regular-build/lib/regular/ledger.js')
const {sendNextBill,pollNextPayment} = require('../../../.regular-build/lib/regular/billing.js')
const {run} = require('../../../scripts/regular-followup.cjs')
const {cardConfig} = require('../../../.regular-build/lib/regular/card-reader.js')
const {regularAdmin} = require('../../../.regular-build/lib/regular/admin-http.js')
const {syncCards} = require('../../../.regular-build/lib/regular/cards.js')
const dbName = 'regular27_qa'
const origin = 'https://regular.example.test'
const migrations = ['001_initial','002_billing','003_lms','004_discord','005_welcome']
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

async function exercise(db,source,api,expectedDb=dbName) {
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
  phase = 'registrations'
  const offer=makeOperon({onlineTuition:10000,offlineTuition:20000,textbookFee:1000,lectureId:'10',lessonId:'20',
    offlineLectureIds:['10'],classes:[{classId:'sat',campus:'검수관',schedule:'토요일 오전'}]},
    {tenantId:'fixture',lectures:[{id:'10',name:'검수',opened:true,lessons:[{id:'20',name:'1~4주'}]}]},true)
  await db.query('UPDATE regular27.intake SET offer=$1',[JSON.stringify(offer)])
  const {classes}=await adminBoard(db)
  const {registration}=await confirmOnsite(db,randomUUID(),{
    student:{name:'가상검수현장',studentPhone:'01000001111',guardianPhone:null},classId:classes[0].classId,
    evidence:{kind:'roster',reference:'검수 명단'},checkedBy:'QA'})
  const input={student:{name:'가상검수온라인',studentPhone:'01000002222',guardianPhone:null},
    classId:'online',payerPhone:'01000002222'}
  const {snapshot}=await previewWeb(db,input)
  const {id}=await registerWeb(db,randomUUID(),input,snapshot,{productId:offer.productId,version:offer.revision,agreed:true})
  let bill
  const mock={accountId:'fixture',async send(b){bill=b;return 'SENT'},async read(){
    return {state:'F',billId:bill.billId,amountWon:bill.amountWon,paidAt:new Date().toISOString()}}}
  const selected={registrationId:id,studentKey:'R27-009'}
  assert.equal(await sendNextBill(db,mock,selected),'sent')
  await db.query('UPDATE regular27.bills SET next_check=now()')
  assert.equal(await pollNextPayment(db,mock,selected),'paid')
  const board=async()=>{
    const response=await regularAdmin(new Request(origin),{enabled:true,origin,rosterSheet:target.spreadsheetId,
      followup:true,authed:async()=>true,run:fn=>fn(db)})
    assert.equal(response.status,200)
    const rows=(await response.json()).registrations
    assert.equal(rows.length,2)
    return rows.map(r=>r.card.status+'/'+r.card.shipping).sort()
  }
  phase='card-status'
  await syncCards(db,target.spreadsheetId,async()=>new Map([
    [registration.studentKey,{status:'submitted',shipping:'pickup',reason:null}],
    [selected.studentKey,{status:'submitted',shipping:'provided',reason:null}],
  ]))
  assert.deepEqual(await board(),['submitted/pickup','submitted/provided'])
  await assert.rejects(syncCards(db,target.spreadsheetId,async()=>{throw Error('fixture')}),/CARD_SYNC_UNCONFIRMED/)
  assert.deepEqual(await board(),['waiting/pending','waiting/pickup'])
  if (!source) {
    await syncCards(db,target.spreadsheetId,async()=>new Map([
      [registration.studentKey,{status:'missing',shipping:'pickup',reason:null}],
      [selected.studentKey,{status:'missing',shipping:'pending',reason:null}],
    ]))
    assert.deepEqual(await board(),['missing/pending','missing/pickup'])
    return {source:'synthetic'}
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
  return {source:'read-only',checkedColumns:cards.checkedColumns,prior:cards.prior,current:cards.current,needsReview:cards.needsReview}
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
    const result=await exercise(client,config,config?getOnly(config.spreadsheetId,data.token):null)
    console.log(JSON.stringify({regular27:'ok',migrations:5,syntheticRoster:7,syntheticRegistrations:2,adminRecovery:true,...result}))
  } finally {await client.end()}
}
module.exports={exercise,getOnly}
if(require.main===module) main().catch(()=>{console.error('REGULAR_QA_FAILED '+phase);process.exitCode=1})

import assert from 'node:assert/strict'
import { after, before, beforeEach, describe, it } from 'node:test'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'
import { checkNextDelivery } from '../.regular-build/lib/regular/delivery-checks.js'
import { deliveryBoard } from '../.regular-build/lib/regular/delivery-admin.js'

const db=new PGlite()
const credentials={apiKey:'unused',apiSecret:'unused'}
const school={enabled:true,authed:async()=>true,run:fn=>fn(db)}
const board=async()=> (await deliveryBoard(school)).json()
const id=randomUUID()
const requests=[]
const byId=new Map()

async function accepted(channel,age='1 minute'){
  const receipt=randomUUID(), message='M-'+randomUUID()
  byId.set(message,receipt)
  if(channel==='welcome')
    await db.query(`INSERT INTO regular27.welcome_messages
      (registration_id,receipt_id,state,finished_at,message_id)
      VALUES($1,$2,'accepted',now()-$4::interval,$3)`,[id,receipt,message,age])
  else if(channel==='reissue')
    await db.query(`INSERT INTO regular27.discord_reissues
      (registration_id,receipt_id,generation,recipient_hash,state,finished_at,message_id)
      VALUES($1,$2,1,'ignored','accepted',now()-$4::interval,$3)`,[id,receipt,message,age])
  else
    await db.query(`INSERT INTO regular27.alert_deliveries
      (registration_id,receipt_id,kind,stage,event_key,state,finished_at,message_id)
      VALUES($1,$2,$5,$6,'example','accepted',now()-$4::interval,$3)`,
      [id,receipt,message,age,channel,channel==='error'?'lms':'paid'])
  return receipt
}
function response(messageId,extra={}){
  return Response.json({messageList:{[messageId]:{
    messageId,status:'COMPLETE',statusCode:'4000',type:'ATA',replacement:false,
    customFields:{pkjmathReceiptId:byId.get(messageId)},text:'private message',to:'private phone',...extra,
  }}})
}
async function run(mock=response){
  await db.exec('SET ROLE regular27_notices')
  try {
    return await checkNextDelivery(db,credentials,async (input,init)=>{
      const url=new URL(input)
      requests.push({url,init})
      return mock(url.searchParams.get('value'))
    })
  } finally {await db.exec('RESET ROLE')}
}
const retry=()=>db.exec("UPDATE regular27.delivery_checks SET next_try=now() WHERE result='pending'")

describe('정규반 알림톡 최종 발송 확인',()=>{
  before(async()=>{
    for(const file of ['001_initial','002_billing','003_lms','004_discord','005_welcome','006_recovery',
      '007_admin_edits','008_manual_lms','009_external_paid','010_products','011_operational_alerts',
      '012_access_checks','013_bill_closure','014_delivery_checks','015_incident_times','016_recipient_verification'])
      await db.exec(readFileSync(new URL('../db/regular/'+file+'.sql',import.meta.url),'utf8'))
    await db.exec(readFileSync(new URL('../db/regular-ops/alert-candidates.sql',import.meta.url),'utf8'))
    await db.exec(`CREATE ROLE regular27_notices;
      CREATE ROLE regular27_lms;
      GRANT USAGE ON SCHEMA regular27 TO regular27_notices`)
    await db.exec(readFileSync(new URL('../db/regular-ops/alert-roles.sql',import.meta.url),'utf8'))
  })
  after(()=>db.close())
  beforeEach(async()=>{
    requests.length=0
    byId.clear()
    await db.exec(`TRUNCATE regular27.students,regular27.delivery_checks CASCADE;
      UPDATE regular27.delivery_monitor SET enabled_at=now()-interval '3 days',seen_at=NULL;
      INSERT INTO regular27.students(student_key,name,student_phone) VALUES('R27-099','모의학생','01000000001')`)
    await db.query(`INSERT INTO regular27.registrations
      (id,student_key,class_id,class_label,mode,source,state,tuition,textbook_fee,section,evidence,checked_by,confirmed_at,month)
      VALUES($1,'R27-099','A','반','offline','onsite','confirmed',10000,0,'{}',
         '{"kind":"roster","reference":"qa"}','qa',now(),to_char(now() AT TIME ZONE 'Asia/Seoul','YYYY-MM'))`,[id])
    await db.query('INSERT INTO regular27.discord_links(registration_id) VALUES($1)',[id])
  })

  it('학생 안내, 재발급, 등록·오류 알림을 한 건씩 GET으로만 확인하고 같은 메시지를 재발송하지 않는다',async()=>{
    for(const channel of ['welcome','reissue','registration','error']) {
      await accepted(channel)
      assert.equal(await run(),'delivered')
    }
    assert.equal(await run(),'empty')
    assert.equal(requests.length,4)
    for(const {url,init} of requests){
      assert.equal(url.origin+url.pathname,'https://api.solapi.com/messages/v4/list')
      assert.equal(init.method,'GET')
      assert.equal(init.body,undefined)
      assert.equal(init.redirect,'error')
      assert.equal(url.searchParams.get('criteria'),'messageId')
      assert.equal(url.searchParams.get('cond'),'eq')
      assert.equal(url.searchParams.get('limit'),'1')
      assert.ok(byId.has(url.searchParams.get('value')))
    }
    assert.equal((await db.query("SELECT * FROM regular27.delivery_status WHERE state='delivered'")).rows.length,4)
    assert.deepEqual((await board()).issues,[])
  })

  it('솔라피 조회 거절은 즉시 알리고 빈 조회 주기가 지나도 실제 정상 결과가 올 때까지 유지한다',async()=>{
    await accepted('welcome')
    assert.equal(await run(()=>new Response('',{status:403})),'pending')
    assert.equal((await board()).lookupDenied,true)
    assert.equal(await run(),'empty')
    assert.equal((await board()).healthy,false)
    await retry()
    assert.equal(await run(),'delivered')
    assert.equal((await board()).lookupDenied,false)
    assert.equal((await board()).healthy,true)
  })

  it('카카오톡 미사용 최종 실패와 조회 장애를 구별하고 발송 원본은 접수 상태로 보존한다',async()=>{
    await accepted('welcome')
    assert.equal(await run(key=>response(key,{statusCode:'3104'})),'failed')
    const {rows:[entry]}=await db.query('SELECT state FROM regular27.welcome_messages')
    assert.equal(entry.state,'accepted')
    assert.equal((await board()).issues[0].state,'failed')
    assert.equal(await run(),'empty')
    await accepted('reissue','17 minutes')
    assert.equal(await run(()=>{throw Error('private phone')}),'timeout')
    assert.equal((await board()).issues[1].state,'timeout')
    await retry()
    assert.equal(await run(),'delivered')
    assert.equal((await board()).issues.length,1)
    assert.equal(requests.length,3)
  })

  it('전송 중, 잘못된 영수증, 대체 문자, 다른 ID, API 장애는 확정 상태로 판단하지 않는다',async()=>{
    await accepted('welcome')
    for(const mock of [
      key=>response(key,{statusCode:'2000'}),key=>response(key,{statusCode:'3000'}),
      key=>response(key,{status:'SENDING',statusCode:'3104'}),
      key=>response(key,{customFields:{pkjmathReceiptId:randomUUID()}}),
      key=>response(key,{replacement:true}),key=>response(key,{messageId:'unrelated'}),
      ()=>Response.json({messageList:{}}),()=>new Response('',{status:503}),
    ]){
      assert.equal(await run(mock),'pending')
      assert.equal(await run(),'empty')
      await retry()
    }
    assert.equal((await board()).issues.length,0)
    assert.equal(await run(),'delivered')
  })

  it('점검 작업자가 멈춰도 15분 뒤 관리자 화면에서 확인되고 48시간 뒤에는 반복 조회를 종료한다',async()=>{
    await accepted('registration','49 hours')
    assert.equal((await board()).healthy,false)
    assert.equal((await board()).issues[0].state,'timeout')
    assert.equal(await run(key=>response(key,{status:'PENDING'})),'timeout')
    assert.equal((await board()).healthy,true)
    assert.equal(await run(),'empty')
    await db.exec("UPDATE regular27.delivery_monitor SET seen_at=now()-interval '4 minutes'")
    assert.equal((await board()).healthy,false)
    assert.equal((await board()).issues.length,1)
  })

  it('구버전 접수 내역은 소급 조회하지 않으며 조회 도중 다른 작업자가 인계받은 결과를 덮지 않는다',async()=>{
    await accepted('registration','4 days')
    assert.equal(await run(),'empty')
    await accepted('error')
    assert.equal(await run(async key=>{
      await db.exec("UPDATE regular27.delivery_checks SET lease=gen_random_uuid()")
      return response(key)
    }),'stale')
    assert.equal(await run(),'empty')
    await retry()
    assert.equal(await run(key=>response(key,{statusCode:'3111'})),'failed')
    assert.equal((await board()).issues.length,1)
    assert.match((await board()).issues[0].message,/처리 오류.*대치온/)
  })

  it('관리자에게 관리번호와 단계만 표시하고 발송 정보·인증값은 반환하지 않는다',async()=>{
    await accepted('error')
    await run(key=>response(key,{statusCode:'3104'}))
    const res=await deliveryBoard(school)
    assert.equal(res.status,200)
    assert.match(res.headers.get('cache-control'),/no-store/)
    const data=await res.text()
    assert.match(data,/R27-099/)
    assert.doesNotMatch(data,/모의학생|01000000001|private|M-[\da-f]{8}|receipt|message_id|unused/)
    assert.equal((await deliveryBoard({...school,authed:async()=>false})).status,401)
    assert.equal((await deliveryBoard({...school,enabled:false})).status,404)
    assert.equal((await deliveryBoard({...school,run:()=>{throw Error('private')}})).status,503)
  })

  it('학생 안내 실패는 운영자 경보가 되며 운영 알림의 실패는 새 경보를 만들지 않는다',async()=>{
    await db.query(`UPDATE regular27.registrations SET section='{"classId":"A","mode":"offline"}' WHERE id=$1`,[id])
    await db.query("INSERT INTO regular27.lms_jobs(registration_id,tenant_id) VALUES($1,'example')",[id])
    await db.query("INSERT INTO regular27.requests VALUES(gen_random_uuid(),'example',$1,'onsite',now())",[id])
    const issues=async()=> (await db.query(`SELECT stage,problem FROM regular27.alert_candidates
      WHERE registration_id=$1 AND kind='error'`,[id])).rows
    await accepted('welcome')
    await run(key=>response(key,{statusCode:'3104'}))
    assert.deepEqual(await issues(),[{stage:'welcome',problem:'failed'}])
    await accepted('error')
    await run(key=>response(key,{statusCode:'3111'}))
    assert.deepEqual(await issues(),[{stage:'welcome',problem:'failed'}])
    await accepted('reissue','16 minutes')
    assert.deepEqual(await issues(),[{stage:'reissue',problem:'timeout'}])
    assert.equal(await run(),'delivered')
    assert.deepEqual(await issues(),[])
  })
})

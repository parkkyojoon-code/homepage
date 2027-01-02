import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {PGlite} from '@electric-sql/pglite'
import {regularAlertSettings} from '../.regular-build/lib/regular/alert-settings.js'

const origin='https://alerts.example.org'
const disabled={version:randomUUID(),registrationPhone:'',errorPhone:''}
function request(ports,body,source=origin){
  const options=body===undefined ? {} : {method:'PUT',headers:{origin:source,'Content-Type':'application/json'},
    body:JSON.stringify(body)}
  return regularAlertSettings(new Request(origin+'/api/admin/regular/alerts',options),{origin,enabled:true,authed:async()=>true,...ports})
}

test('운영 알림은 관리자와 요청 출처를 확인하고 잘못된 입력·예외에 수신 번호를 노출하지 않는다',async()=>{
  let writes=0
  const run=async()=>{writes++;throw Error('01000000001')}
  for (const body of [undefined,disabled]){
    assert.equal((await request({run,enabled:false},body)).status,404)
    assert.equal((await request({run,authed:async()=>false},body)).status,401)
  }
  assert.equal((await request({run},disabled,'https://other.example.org')).status,403)
  for(const body of [{...disabled,errorPhone:'010-123-4567'}, {...disabled,registrationPhone:'+821000000000'},
    {...disabled,registrationReady:true},{registrationPhone:'',version:disabled.version},{...disabled,version:''}]){
    assert.equal((await request({run},body)).status,400)
  }
  assert.equal((await request({run},{...disabled,errorPhone:'0'.repeat(1200)})).status,413)
  assert.equal(writes,0)
  const unavailable=await request({run},{...disabled,errorPhone:'01000000001'})
  assert.equal(unavailable.status,503)
  assert.doesNotMatch(await unavailable.text(),/01000000001/)
})

test('두 수신 번호를 개별 변경하고 과거 건 발송 방지 시각·충돌·작업자 연결 상태를 확인한다',async t=>{
  const db=new PGlite()
  t.after(()=>db.close())
  for(const migration of ['001_initial','002_billing','003_lms','004_discord','005_welcome','006_recovery',
    '007_admin_edits','008_manual_lms','009_external_paid','010_products','011_operational_alerts',
      '012_access_checks','013_bill_closure','014_delivery_checks','015_incident_times','016_recipient_verification'])
    await db.exec(readFileSync(new URL('../db/regular/'+migration+'.sql',import.meta.url),'utf8'))
  async function call(body,status=200){
    const res=await request({run:fn=>fn(db)},body)
    assert.equal(res.status,status)
    assert.match(res.headers.get('cache-control'),/no-store/)
    return res.json()
  }
  const start=async()=> (await db.query(`SELECT registration_since::text AS a,error_since::text AS b
    FROM regular27.alert_settings WHERE singleton`)).rows[0]
  const initial=await call()
  assert.equal(initial.registrationPhone,'')
  assert.equal(initial.errorPhone,'')
  assert.equal(initial.workerStatus,'waiting')
  assert.equal(initial.reviewCount,0)
  const first={version:initial.version,registrationPhone:'010-0000-0001',errorPhone:'010 0000 0002'}
  const saved=await call(first)
  assert.notEqual(saved.version,initial.version)
  assert.equal(saved.registrationPhone,'01000000001')
  assert.equal(saved.errorPhone,'01000000002')
  assert.equal(saved.registrationVerified,false)
  assert.equal(saved.errorVerified,false)
  const since=await start()
  assert.ok(since.a && since.b)
  await call({...first,errorPhone:''},409)
  assert.deepEqual(await call(),saved)
  await db.exec(`UPDATE regular27.alert_settings SET worker_seen_at=now(),error_ready=true,
    error_since=now()-interval '1 day'`)
  const changed=await start()
  const one=await call({...first,version:saved.version,registrationPhone:'  '})
  assert.equal(one.registrationPhone,'')
  assert.equal(one.workerStatus,'active')
  assert.equal(one.errorReady,true)
  assert.equal(one.registrationReady,false)
  assert.deepEqual(await start(),{a:null,b:changed.b})
  const other=await call({...first,version:one.version,errorPhone:'01000000003'})
  assert.notEqual((await start()).b,changed.b)
  await db.exec(`UPDATE regular27.alert_settings SET worker_seen_at=now()-interval '4 minutes'`)
  assert.equal((await call()).workerStatus,'stale')
  await db.exec(`
    INSERT INTO regular27.students(student_key,name,student_phone) VALUES('R27-008','예시학생','01000000004');
    INSERT INTO regular27.registrations(id,student_key,class_id,class_label,mode,source,state,tuition,textbook_fee,section,web_quote)
      VALUES(gen_random_uuid(),'R27-008','online','온라인','online','web','waiting',39000,0,'{}','{}');
    UPDATE regular27.alert_settings SET error_verified=true;
    INSERT INTO regular27.alert_deliveries(registration_id,kind,stage,event_key,receipt_id,state,started_at,finished_at)
      SELECT id,'error','billing',event,gen_random_uuid(),state_value,start_at,end_at FROM regular27.registrations
      CROSS JOIN (VALUES ('queued','sending',now(),NULL),('stalled','sending',now()-interval '4 minutes',NULL),
        ('failed','review',now(),now())) AS alerts(event,state_value,start_at,end_at)`)
  assert.equal((await call()).reviewCount,2)
  await call({...disabled,version:other.version})
  assert.deepEqual(await start(),{a:null,b:null})
})

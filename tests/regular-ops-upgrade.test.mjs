import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes,randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'
import { run } from '../scripts/regular.cjs'
import { install as installRoster,assertScope } from '../scripts/regular-roster-access.cjs'
import { dispatchOneAlert } from '../.regular-build/lib/regular/alert-dispatch.js'
import { checkNextDelivery } from '../.regular-build/lib/regular/delivery-checks.js'
import { handleRecipientCheck,sendNextCode } from '../.regular-build/lib/regular/recipient-verification.js'
import { requestBillClosure,verifyNextBillClosure } from '../.regular-build/lib/regular/bill-closure.js'

const sql=name=>readFileSync(new URL('../db/'+name+'.sql',import.meta.url),'utf8')
test('배포 이미지에 정규반 변경 명령이 사용하는 운영 SQL을 모두 포함한다',()=>{
  const entry=readFileSync(new URL('../scripts/regular.cjs',import.meta.url),'utf8')
  const docker=readFileSync(new URL('../workers/regular/Dockerfile',import.meta.url),'utf8')
  const copies=docker.split(/\r?\n/).filter(line=>line.startsWith('COPY ')&&line.endsWith(' ./db/regular-ops/'))
    .flatMap(line=>line.split(/\s+/).slice(1,-1))
  const paths=entry.match(/db\/regular-ops\/[\w-]+\.sql/g)
  assert.ok(paths?.includes('db/regular-ops/safeguard-roles.sql'))
  for(const path of paths) {
    assert.ok(copies.includes(path),path)
    assert.ok(readFileSync(new URL('../'+path,import.meta.url),'utf8').trim(),path)
  }
})
const paid=randomUUID(),reserved=randomUUID(),bill='80000000000000000002'
const api={accountId:'fixture',async read(billId,options){
  assert.equal(billId,bill)
  assert.equal(options.verifyDestroyed,true)
  return {state:'D',billId,amountWon:null,paidAt:null,unpaidDestroyed:true}
}}

// 011 installations already have a view with consumers and column grants.
// Reproduce its public contract, without relying on git history in CI.
const legacy=`
  CREATE VIEW regular27.alert_candidates WITH (security_barrier=true) AS
  SELECT r.id AS registration_id,s.student_key,s.name AS student_name,s.student_phone,
    coalesce(s.guardian_phone,'') AS guardian_phone,'온라인'::text AS campus,
    'registration'::text AS kind,'paid'::text AS stage,'paid'::text AS problem,
    r.confirmed_at AS event_at,'paid'::text AS event_key
  FROM regular27.registrations r JOIN regular27.students s USING(student_key)
  WHERE r.state='confirmed';
  CREATE VIEW regular27.legacy_reader AS SELECT event_key FROM regular27.alert_candidates;
  CREATE ROLE regular27_lms;
  CREATE ROLE regular27_cards;
  CREATE ROLE regular27_discord;
  CREATE ROLE regular27_billing;
  CREATE ROLE regular27_notices;
  GRANT USAGE ON SCHEMA regular27 TO regular27_discord;
  GRANT SELECT(id,section) ON regular27.registrations TO regular27_discord;
  GRANT SELECT(registration_id,discord_id,bound_at,state,guild_id,role_id,category_id,
      invite_until,invite_requested,role_started,room_started,room_id,next_try,failures,lease,lease_until),
    UPDATE(state,issue,guild_id,role_id,category_id,invite_code,invite_until,invite_requested,
      role_started,room_started,room_id,ready_at,next_try,failures,lease,lease_until)
    ON regular27.discord_links TO regular27_discord;
  GRANT SELECT(tag_state,tag_updated_at),UPDATE(tag_state,tag_updated_at)
    ON regular27.lms_jobs TO regular27_lms;
  GRANT SELECT ON regular27.alert_candidates TO regular27_notices;
  GRANT SELECT(singleton,registration_phone,registration_since,error_phone,error_since),
    UPDATE(worker_seen_at,registration_ready,error_ready) ON regular27.alert_settings TO regular27_notices;
  GRANT SELECT(registration_id,kind,stage,event_key,receipt_id,state,started_at),
    INSERT(registration_id,kind,stage,event_key,receipt_id,state),UPDATE(state,finished_at,message_id)
    ON regular27.alert_deliveries TO regular27_notices;
  -- Only the columns named by the existing LMS grants are needed for these fixtures.
  CREATE SCHEMA daechion_orders;
  CREATE SCHEMA daechion_automation;
  CREATE TABLE daechion_orders.phone_claims(phone text);
  CREATE TABLE daechion_automation.identity_phone_claims(phone text);
  CREATE TABLE daechion_automation.browser_sessions(tenant_id text,seed_fingerprint text,
    state_ciphertext text,revision int,updated_at timestamptz);`

const records=`
  UPDATE regular27.intake SET roster_imported_at=now(),roster_file='qa',master_gid=0,january_gid=1;
  INSERT INTO regular27.students(student_key,name,student_phone) VALUES
    ('R27-008','가상학생 A','01000000008'),('R27-009','가상학생 B','01000000009');
  INSERT INTO regular27.registrations(id,student_key,class_id,class_label,mode,source,state,tuition,textbook_fee,
    section,web_quote,month,paid_amount,paid_on,confirmed_at)
  VALUES ('${paid}','R27-008','A','온라인','online','web','confirmed',1000,0,'{"classId":"A","mode":"online"}',
    '{"productId":"operon-2027","section":{"classId":"A","mode":"online"},"student":{"studentPhone":"01000000008"}}',
    '2027-01',1000,'2027-01-05',now()-interval '5 minutes'),
    ('${reserved}','R27-009','B','온라인','online','web','reserved',1000,0,'{"classId":"B","mode":"online"}',
    '{"productId":"operon-2027","section":{"classId":"B","mode":"online"},"student":{"studentPhone":"01000000009"}}',
    NULL,NULL,NULL,NULL);
  INSERT INTO regular27.requests(request_key,registration_id,source,fingerprint)
    SELECT gen_random_uuid(),id,'web','test' FROM regular27.registrations;
  INSERT INTO regular27.bills(registration_id,account,bill_id,phase,checked_at,reason,paid_at)
    VALUES ('${paid}','fixture','80000000000000000001','paid',now(),NULL,now()-interval '5 minutes'),
           ('${reserved}','fixture','${bill}','review',now(),'destroyed',NULL);
  INSERT INTO regular27.lms_jobs(registration_id,tenant_id,student_id,linked_at,state,finished_at)
    VALUES ('${paid}','fixture',7,now(),'done',now());
  INSERT INTO regular27.lms_grants(registration_id,lecture_id,first_lesson_id,lesson_ids,state,verified_at)
    VALUES ('${paid}',77,111,'[111]','done',now());
  INSERT INTO regular27.roster_jobs(registration_id,state,synced_at) VALUES ('${paid}','synced',now());
  INSERT INTO regular27.discord_links(registration_id,token_hash) VALUES ('${paid}','placeholder');
  INSERT INTO regular27.welcome_messages(registration_id,receipt_id,message_id,state,finished_at)
    VALUES ('${paid}',gen_random_uuid(),'previous-welcome','accepted',now()-interval '3 minutes');
  INSERT INTO regular27.card_checks(registration_id,status,shipping,reason)
    VALUES ('${paid}','review','pending','duplicate');
  UPDATE regular27.alert_settings SET registration_phone='01000000004',error_phone='01000000005',
    registration_since=now()-interval '1 hour',error_since=now()-interval '1 hour';
  INSERT INTO regular27.alert_deliveries(registration_id,kind,stage,event_key,receipt_id,message_id,state,finished_at)
    VALUES ('${paid}','registration','paid','paid',gen_random_uuid(),'previous-paid','accepted',now()),
      ('${paid}','error','cards','cards:duplicate',gen_random_uuid(),'previous-card','accepted',now()),
      ('${reserved}','error','payment','payment:destroyed',gen_random_uuid(),'previous-bill','accepted',now());`

test('운영 DB 011에서 정규반 신뢰성 보완을 적용하고 기존 권한·발송 이력을 보존한다',async t=>{
  const pg=new PGlite()
  t.after(()=>pg.close())
  const db={query:async(sql,args)=>args?.length ? pg.query(sql,args):(await pg.exec(sql)).at(-1)}
  const rows=async sql=>(await pg.query(sql)).rows
  const role=async(name,op)=>{
    await pg.exec('SET ROLE regular27_'+name)
    try{return await op()}finally{await pg.exec('RESET ROLE')}
  }
  for(const file of ['001_initial','002_billing','003_lms','004_discord','005_welcome','006_recovery',
    '007_admin_edits','008_manual_lms','009_external_paid','010_products','011_operational_alerts'])
    await pg.exec(sql('regular/'+file))
  await pg.exec(legacy)
  await pg.exec(sql('regular-ops/worker-roles'))
  await pg.exec(sql('regular-ops/product-roles'))
  await pg.exec(records)
  await installRoster(db,randomBytes(24).toString('hex'))
  const dbName=(await rows('SELECT current_database() AS name'))[0].name
  const migrate=(name=dbName)=>run(['migrate-reliability',name],{},{withClient:fn=>fn(db)})
  const upgrade=()=>run(['migrate-safeguards',dbName],{},{withClient:fn=>fn(db)})
  const history=()=>rows(`SELECT r.id,r.student_key,r.state,r.paid_amount,r.paid_on,b.bill_id,b.phase,
    a.receipt_id,a.kind,a.event_key,a.message_id,a.finished_at,w.message_id AS welcome
    FROM regular27.registrations r JOIN regular27.bills b ON b.registration_id=r.id
    JOIN regular27.alert_deliveries a ON a.registration_id=r.id
    LEFT JOIN regular27.welcome_messages w ON w.registration_id=r.id ORDER BY a.message_id`)
  const original=await history()

  await t.test('마지막 권한 부여 실패 시 012부터 뷰 변경까지 한 번에 되돌린다',async()=>{
    await assert.rejects(migrate('wrong'),/DATABASE_MISMATCH/)
    await assert.rejects(upgrade(),/SAFEGUARDS_REQUIRE_SCHEMA_016/)
    await pg.exec('ALTER ROLE regular27_billing RENAME TO inactive_billing')
    await assert.rejects(migrate(),{code:'42704'})
    assert.deepEqual(await rows(`SELECT to_regclass('regular27.bill_closures') AS closure,
      to_regclass('regular27.delivery_checks') AS delivery,to_regclass('regular27.recipient_checks') AS recipients,
      EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid='regular27.lms_grants'::regclass
        AND attname='first_video_verified' AND NOT attisdropped) AS changed`),
    [{closure:null,delivery:null,recipients:null,changed:false}])
    assert.deepEqual(await rows('SELECT * FROM regular27.legacy_reader'),[{event_key:'paid'}])
    assert.deepEqual(await history(),original)
    await pg.exec('ALTER ROLE inactive_billing RENAME TO regular27_billing')
  })

  await t.test('이전 학생·결제·알림 기록을 보존하고 반복 실행도 기존 자료를 훼손하지 않는다',async()=>{
    assert.deepEqual(await migrate(),{schema:'regular27'})
    await assert.rejects(migrate(),{code:'42701'})
    assert.deepEqual(await history(),original)
    assert.deepEqual(await rows('SELECT first_video_verified FROM regular27.lms_grants'),[{first_video_verified:null}])
    assert.deepEqual(await rows('SELECT * FROM regular27.delivery_receipts'),[])
    assert.deepEqual(await rows('SELECT event_key FROM regular27.legacy_reader ORDER BY event_key'),
      ['cards:duplicate','paid','payment:destroyed'].map(event_key=>({event_key})))
    await assertScope(db)
  })

  const sent=[]
  const sender={ready:{registration:true,error:true},async send(m){
    sent.push(m.candidate.eventKey)
    return {accepted:true,messageId:'mock-'+sent.length}
  },async sendCode(){throw Error('unexpected verification')}}
  const dispatch=()=>role('notices',()=>dispatchOneAlert(db,sender))
  await t.test('기존 번호 확인 전 발송과 이전 접수의 소급 조회를 막는다',async()=>{
    assert.equal(await dispatch(),'disabled')
    assert.equal(await role('notices',()=>checkNextDelivery(db,{apiKey:'x',apiSecret:'x'},
      ()=>assert.fail('unexpected delivery lookup'))),'empty')
    const [{version}]=await rows('SELECT version FROM regular27.alert_settings')
    for(const kind of ['registration','error']){
      assert.deepEqual(await handleRecipientCheck(db,{version,kind}),{ok:true})
      let code
      assert.equal(await role('notices',()=>sendNextCode(db,async(_phone,_id,value)=>{
        code=value
        return {accepted:true}
      })),'sent')
      assert.deepEqual(await handleRecipientCheck(db,{version,kind,code}),{ok:true})
    }
    assert.equal(await dispatch(),'empty')
    // Even when a historical window is inspected, a processed 011 incident
    // must not turn into a fresh incident until it clears and reopens.
    await pg.exec("UPDATE regular27.alert_settings SET registration_since=now()-interval '1 hour',error_since=now()-interval '1 hour'")
    assert.equal(await dispatch(),'empty')
    assert.deepEqual(sent,[])
    assert.deepEqual(await history(),original)
  })

  await t.test('기존 명단·디스코드·대치온·카드 작업자의 실제 권한으로 수정하고 같은 오류의 재발만 새로 알린다',async()=>{
    await role('lms',async()=>{
      assert.deepEqual(await rows(`UPDATE regular27.lms_grants SET first_video_verified=true
        WHERE state='done' RETURNING first_video_verified`),[{first_video_verified:true}])
      await rows('SELECT alert_since FROM regular27.lms_jobs')
    })
    await role('discord',()=>rows("UPDATE regular27.discord_links SET invite_requested=false WHERE state='issued'"))
    await role('roster',()=>rows("UPDATE regular27.roster_jobs SET synced_at=now() WHERE state='synced'"))
    await role('cards',()=>rows("UPDATE regular27.card_checks SET checked_at=now() WHERE status='review'"))
    assert.equal(await dispatch(),'empty')
    await role('cards',async()=>{
      await rows("UPDATE regular27.card_checks SET status='submitted',shipping='provided',reason=NULL")
      await rows("UPDATE regular27.card_checks SET status='review',shipping='pending',reason='duplicate'")
    })
    assert.equal(await dispatch(),'accepted')
    assert.equal(await dispatch(),'empty')
    assert.equal(sent.length,1)
    assert.match(sent[0],/^cards:duplicate:\d+$/)
  })

  await t.test('파기 확인 요청은 웹에서만 만들고 청구 작업자가 기존 청구서를 대조한 뒤 종결한다',async()=>{
    assert.equal(await requestBillClosure(db,{registrationId:reserved,billId:bill,requestKey:randomUUID(),
      checkedBy:'검수',reason:'잘못된 신청'}),true)
    assert.equal(await role('billing',()=>verifyNextBillClosure(db,api)),'closed')
    assert.deepEqual(await rows('SELECT student_key,state FROM regular27.registrations ORDER BY student_key'),
      [{student_key:'R27-008',state:'confirmed'},{student_key:'R27-009',state:'closed'}])
    assert.equal(await dispatch(),'empty')
  })

  await t.test('작업자의 결제·인증값·다른 서비스에 대한 불필요한 조회와 변경은 계속 차단된다',async()=>{
    for(const [name,query] of [
      ['billing','UPDATE regular27.lms_grants SET first_video_verified=false'],
      ['billing','INSERT INTO regular27.bill_closures DEFAULT VALUES'],
      ['billing','UPDATE regular27.bill_closures SET checked_by=\'수정\''],
      ['notices','SELECT verifier FROM regular27.recipient_checks'],
      ['notices','UPDATE regular27.alert_settings SET registration_verified=true'],
      ['notices','SELECT * FROM regular27.bills'],
      ['lms','UPDATE regular27.registrations SET state=\'closed\''],
      ['cards','UPDATE regular27.card_checks SET alert_since=NULL'],
      ['discord','SELECT * FROM regular27.delivery_receipts'],
      ['roster','SELECT registration_phone FROM regular27.alert_settings'],
    ]) await assert.rejects(role(name,()=>rows(query)),{code:'42501'})
  })

  await t.test('016에서 019로 업그레이드할 때 청구·등록 이력과 명단 작업자의 최소 권한을 보존한다',async()=>{
    const snapshot=await history()
    await pg.exec('ALTER ROLE regular27_billing RENAME TO disabled_billing')
    await assert.rejects(upgrade(),{code:'42704'})
    await pg.exec('ALTER ROLE disabled_billing RENAME TO regular27_billing')
    assert.equal((await rows(`SELECT to_regclass('regular27.lms_guard') AS v`))[0].v,null)
    await assertScope(db)
    await upgrade()
    await assert.rejects(upgrade(),/SAFEGUARDS_REQUIRE_SCHEMA_016/)
    await assertScope(db)
    assert.deepEqual(await history(),snapshot)
    await role('roster',()=>rows('UPDATE regular27.roster_jobs SET write_started=write_started RETURNING write_started'))
    await role('billing',()=>rows('SELECT registration_id FROM regular27.lms_bill_ready'))
    await role('lms',()=>rows('SELECT * FROM regular27.lms_guard'))
    await role('lms',()=>rows('SELECT * FROM regular27.lms_bill_input'))
    await assert.rejects(role('billing',()=>rows('SELECT * FROM regular27.lms_legacy_holds')),{code:'42501'})
    await assert.rejects(role('roster',()=>rows('SELECT * FROM regular27.lms_actions')),{code:'42501'})
  })
  await t.test('019에서 022 변경을 한 번만 적용하고 이력과 역할을 보존한다',async()=>{
    const processUpgrade=()=>run(['migrate-processing',dbName],{},{withClient:fn=>fn(db)})
    const snapshot=await history()
    await pg.exec('ALTER ROLE regular27_notices RENAME TO disabled_notices')
    await assert.rejects(processUpgrade(),{code:'42704'})
    await pg.exec('ALTER ROLE disabled_notices RENAME TO regular27_notices')
    assert.equal((await rows("SELECT to_regclass('regular27.bill_actions') AS v"))[0].v,null)
    await processUpgrade()
    await assert.rejects(processUpgrade(),/PROCESSING_REQUIRES_SCHEMA_019/)
    await assertScope(db)
    assert.deepEqual(await history(),snapshot)
    await role('notices',()=>rows('SELECT * FROM regular27.welcome_recovery'))
    await role('billing',()=>rows('SELECT * FROM regular27.lms_bill_ready'))
    await role('lms',()=>rows('SELECT * FROM regular27.lms_bill_input'))
    await assert.rejects(role('notices',()=>rows('SELECT * FROM regular27.lms_resumable')),{code:'42501'})
    await assert.rejects(role('billing',()=>rows('SELECT * FROM regular27.bill_actions')),{code:'42501'})
  })
})

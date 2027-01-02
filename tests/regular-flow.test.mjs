import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {PGlite} from '@electric-sql/pglite'
import {fixture,target} from '../.regular-build/tests/regular-fixture.js'
import {regularAdmin} from '../.regular-build/lib/regular/admin-http.js'
import {rosterTargets,seedJanuary,syncOne,requeueReview} from '../.regular-build/lib/regular/worker.js'
import {previewWeb,registerWeb,reserveFirstBill,verifyFirstPayment} from '../.regular-build/lib/regular/ledger.js'

const url='https://example.test'
const sale={productId:'fixture',year:2027,visible:true,revision:'1',
  onlineTuition:35000,offlineTuition:42000,textbookFee:2400,
  sections:[{classId:'on',mode:'online',tenantId:'test',lectureId:'9',lessonId:'10',enabled:true},
    {classId:'off',mode:'offline',campus:'검수',schedule:'월요일',enabled:true}]}
const seeded=()=>{
  const f=fixture()
  for(let i=1;i<=7;i++){
    const key='R27-00'+i,name='가상 학생 '+i
    f.all.push([key,name,i===1?'':'010-0000-100'+i,'0100000200'+i,'2027년 1월','명단 확인'])
    f.month.push([key,name,'미확인','미확인','','미확인','미확인'])
  }
  return f
}
const targets=rosterTargets(target.spreadsheetId,'{"2027-01":83}')
const headers={origin:url,'content-type':'application/json','idempotency-key':randomUUID()}
const request=(data,overrides={})=>new Request(url+'/api/admin/regular',
  data===undefined?{}:{method:'POST',headers:{...headers,...overrides},body:JSON.stringify(data)})

test('disabled, foreign origin and malformed requests do not touch the ledger',async()=>{
  const ports={enabled:true,origin:url,authed:async()=>true,run:()=>assert.fail('database opened')}
  assert.equal((await regularAdmin(request(),{...ports,enabled:false})).status,404)
  assert.equal((await regularAdmin(request({}),{...ports,authed:async()=>false})).status,401)
  assert.equal((await regularAdmin(request({}, {origin:'https://not.example.test'}),ports)).status,403)
  assert.equal((await regularAdmin(request({}, {'content-type':'application/x-www-form-urlencoded'}),ports)).status,415)
  assert.equal((await regularAdmin(request('가'.repeat(3000)),ports)).status,413)
  const outage=await regularAdmin(request(),{...ports,run:()=>{throw Error('private-cell-value')}})
  assert.equal(outage.status,503)
  assert.doesNotMatch(await outage.text(),/private-cell-value/)
  assert.match(outage.headers.get('cache-control'),/no-store/)
  for(const mapping of ['{"2027-01":0}','{"2027-01":12,"2027-12":12}','{"2027-02":12}']){
    assert.throws(()=>rosterTargets(target.spreadsheetId,mapping))
  }
})

test('첫 수강월이 시트 날짜인 1월 7명만 처음 한 번 가져오고, 잘못된 월이 섞이면 전부 보류한다',async t=>{
  const db=new PGlite()
  t.after(()=>db.close())
  await db.exec(readFileSync(new URL('../db/regular/001_initial.sql',import.meta.url),'utf8'))
  const f=seeded()
  for (const row of f.all.slice(1)) row[4]=46388
  const seed=()=>seedJanuary(db,f.api,target)
  for(const invalid of [46387.9999,46419,0,'46388',' 46388 ','2027년 2월','',null,true]){
    f.all[7][4]=invalid
    await assert.rejects(seed(),/INVALID_INITIAL_ROSTER/)
  }
  f.all[7][4]=46388
  f.month.push(['R27-008','추가 행'])
  await assert.rejects(seed(),/INVALID_INITIAL_ROSTER/)
  f.month.pop()
  assert.equal((await db.query('SELECT count(*)::int n FROM regular27.students')).rows[0].n,0)
  assert.deepEqual(await seed(),{imported:7,missingStudentPhone:1})
  f.all[1][4]='2027년 1월'
  f.all[7][4]=46418.9999
  await assert.rejects(seed(),/ALREADY_IMPORTED/)
  assert.equal((await db.query('SELECT count(*)::int n FROM regular27.students WHERE preexisting')).rows[0].n,7)
  assert.equal(f.writes.length,0)
})

test('first signups use an isolated roster; no hidden duplicate after lost reply or worker restart',async t=>{
  const db=new PGlite()
  t.after(()=>db.close())
  await db.exec(readFileSync(new URL('../db/regular/001_initial.sql',import.meta.url),'utf8'))
  await db.exec(readFileSync(new URL('../db/regular/002_billing.sql',import.meta.url),'utf8'))
  for(const file of ['003_lms','004_discord','005_welcome','006_recovery','007_admin_edits','008_manual_lms','009_external_paid','017_roster_writes'])
    await db.exec(readFileSync(new URL('../db/regular/'+file+'.sql',import.meta.url),'utf8'))
  const ports={enabled:true,origin:url,authed:async()=>true,run:fn=>fn(db)}
  const f=seeded()
  const count=async table=>(await db.query('SELECT count(*)::int AS n FROM regular27.'+table)).rows[0].n
  await db.query('UPDATE regular27.intake SET offer=$1',[JSON.stringify(sale)])
  const bad=seeded()
  bad.month[4][0]=bad.month[1][0]
  await assert.rejects(seedJanuary(db,bad.api,target),/INVALID_INITIAL_ROSTER/)
  bad.month[4][0]=bad.all[4][0]
  bad.all[7][2]=bad.all[1][3]
  await assert.rejects(seedJanuary(db,bad.api,target),/INVALID_INITIAL_ROSTER/)
  assert.equal(await count('students'),0)
  assert.equal((await regularAdmin(request(),ports)).status,503)
  assert.deepEqual(await seedJanuary(db,f.api,target),{imported:7,missingStudentPhone:1})
  await assert.rejects(seedJanuary(db,f.api,target),/ALREADY_IMPORTED/)
  assert.equal(await count('registrations'),0)
  assert.equal(await count('roster_jobs'),0)
  assert.equal(f.writes.length,0)
  const board=async()=> (await regularAdmin(request(),ports)).json()
  const [offer]=(await board()).classes
  assert.equal('month' in offer,false)
  const {classId}=offer
  const student={name:'신규 검수',studentPhone:'01000003008',guardianPhone:null}
  const body={classId,student,checkedBy:'검수자',evidence:{kind:'roster',reference:'명단 8번'}}
  const post=data=>regularAdmin(request(data),ports)
  t.mock.method(Date,'now',()=>Date.parse('2027-01-10T12:00:00+09:00'))
  assert.equal((await post({...body,month:'2027-03'})).status,400)
  assert.equal((await post({...body,paid:true})).status,400)
  assert.equal((await post({...body,student:{...student,name:'가상 학생 1'}})).status,409)
  assert.equal((await post({...body,student:{...student,studentPhone:'01000002002'}})).status,409)
  const r=await post(body)
  assert.equal(r.status,201)
  const result=await r.json()
  assert.equal(result.registration.studentKey,'R27-008')
  assert.equal(result.registration.month,'2027-01')
  assert.equal(result.registration.paid,false)
  assert.equal(result.registration.rosterState,'pending')
  assert.equal((await (await post(body)).json()).duplicate,true)
  assert.equal((await post({...body,checkedBy:'다른 담당'})).status,409)
  assert.equal(await count('bills'),0)
  assert.equal(await count('roster_jobs'),1)
  const calls=f.calls()
  await assert.rejects(syncOne(db,f.api,rosterTargets('another_matching_template','{"2027-01":83}')),/ROSTER_FILE_MISMATCH/)
  assert.equal(f.calls(),calls)
  assert.doesNotMatch(JSON.stringify(await board()),/010000|명단 8번|검수자/)
  f.flags.lostReply=true
  assert.equal(await syncOne(db,f.api,targets),'pending')
  assert.equal(await syncOne(db,f.api,targets),'empty')
  f.flags.lostReply=false
  await db.query('UPDATE regular27.roster_jobs SET next_try=now()')
  assert.equal(await syncOne(db,f.api,targets),'synced')
  assert.equal((await board()).registrations[0].rosterState,'synced')
  assert.equal(f.writes.length,1)
  assert.deepEqual(f.month[8].slice(0,8),['R27-008','신규 검수','현강','검수 · 월요일',42000,'홈페이지 청구 없음','미확인','미등록'])
  const web={classId:'on',student:{name:'온라인 검수',studentPhone:'01000003009'},payerPhone:'01000009999'}
  const q=await previewWeb(db,web)
  assert.equal('month' in q,false)
  const {id}=await registerWeb(db,randomUUID(),web,q.snapshot)
  const billId='00000000000000000009'
  await reserveFirstBill(db,id,'test',billId)
  assert.equal(await syncOne(db,f.api,targets),'empty')
  await db.query("UPDATE regular27.bills SET reserved_at='2027-01-30T12:00:00+09:00' WHERE registration_id=$1",[id])
  await verifyFirstPayment(db,id,{accountId:'test',read:async()=>({
    state:'F',amountWon:37400,paidAt:'2027-01-31T14:59:59Z',billId,
  })},Date.parse('2027-02-01T02:00:00Z'))
  await db.query("UPDATE regular27.roster_jobs SET lease=$1,next_try=now()-interval '1 minute' WHERE registration_id=$2",[randomUUID(),id])
  assert.equal(await syncOne(db,f.api,targets),'synced')
  assert.deepEqual(f.month[9].slice(0,8),['R27-009','온라인 검수','온라인','온라인',35000,'발송 완료','확인','미등록'])
  assert.equal(f.all.length,10)
  assert.equal(f.month.length,10)
  assert.doesNotMatch(JSON.stringify(f.all),/01000009999/)
  const manual={...body,student:{name:'수기 확인',studentPhone:'01000003010'}}
  const r2=await regularAdmin(request(manual,{'idempotency-key':randomUUID()}),ports)
  assert.equal(r2.status,201)
  f.month.push(['R27-010','담당자 기록'])
  assert.equal(await syncOne(db,f.api,targets),'review')
  assert.equal((await board()).registrations.find(row=>row.studentKey==='R27-010').rosterState,'review')
  assert.equal(f.month.at(-1)[1],'담당자 기록')
  assert.equal(f.writes.length,2)
  assert.equal(await syncOne(db,f.api,targets),'empty')
  assert.deepEqual(await requeueReview(db,'R27-008'),{requeued:0})
  assert.deepEqual(await requeueReview(db,'R27-010'),{requeued:1})
  assert.equal(await syncOne(db,f.api,targets),'review')
  assert.equal(f.writes.length,2)

  // A new payment needs its actual month, even if the worker catches up in March.
  const next={...web,student:{name:'이월 검수',studentPhone:'01000003011'}}
  const quote=await previewWeb(db,next)
  const order=await registerWeb(db,randomUUID(),next,quote.snapshot)
  const febBill='00000000000000000011'
  await reserveFirstBill(db,order.id,'test',febBill)
  await db.query("UPDATE regular27.bills SET reserved_at='2027-02-25T09:00:00+09:00' WHERE registration_id=$1",[order.id])
  await verifyFirstPayment(db,order.id,{accountId:'test',read:async()=>({
    state:'F',amountWon:37400,paidAt:'2027-02-25T01:00:00Z',billId:febBill,
  })},Date.parse('2027-03-01T00:00:00Z'))
  assert.equal(await syncOne(db,f.api,targets),'missing-month')
  const delayed=async()=>(await board()).registrations.find(row=>row.studentKey==='R27-011').rosterDelayed
  assert.equal(await delayed(),false)
  await db.query("UPDATE regular27.roster_jobs SET attempts=5,next_try=now()+interval '3 minutes' WHERE registration_id=$1",[order.id])
  assert.equal(await delayed(),true)
  await db.query("UPDATE regular27.roster_jobs SET attempts=0,next_try=now()-interval '15 minutes' WHERE registration_id=$1",[order.id])
  assert.equal(await delayed(),true)
  assert.equal((await db.query('SELECT attempts FROM regular27.roster_jobs WHERE registration_id=$1',[order.id])).rows[0].attempts,0)
  assert.equal(f.writes.length,2)
  const feb=fixture()
  feb.all.push(...f.all.slice(1))
  Object.assign(feb.info[1],{title:'2027년 2월',sheetId:84})
  const winter=rosterTargets(target.spreadsheetId,'{"2027-01":83,"2027-02":84}')
  assert.equal(await syncOne(db,feb.api,winter),'synced')
  assert.equal(await delayed(),false)
  assert.equal(feb.all.at(-1)[4],'2027년 2월')
  assert.deepEqual(feb.month[1].slice(0,3),['R27-011','이월 검수','온라인'])
  assert.equal(await syncOne(db,feb.api,winter),'empty')
  assert.equal(feb.writes.length,1)
})

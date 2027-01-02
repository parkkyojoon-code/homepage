import {after,before,beforeEach,describe,it} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {PGlite} from '@electric-sql/pglite'
import {fixture,target} from '../.regular-build/tests/regular-fixture.js'
import {adminBoard,confirmOnsite,previewWeb,registerWeb} from '../.regular-build/lib/regular/ledger.js'
import {sendNextBill,pollNextPayment} from '../.regular-build/lib/regular/billing.js'
import {run} from '../scripts/regular.cjs'

const env={REGULAR27_SHEET_ID:target.spreadsheetId,REGULAR27_MONTH_GIDS:'{"2027-01":83}'}
const enabled={...env,REGULAR27_SHEETS_ENABLED:'true',REGULAR27_SHEETS_LOOP_ENABLED:'true'}
const january=Date.parse('2027-01-31T12:00:00+09:00')
const february=Date.parse('2027-02-01T00:05:00+09:00')
const sale={year:2027,revision:randomUUID(),productId:'operon-2027',visible:true,webPublished:true,
  onlineTuition:10000,offlineTuition:24000,textbookFee:1000,sections:[
    {mode:'online',classId:'online',enabled:true,tenantId:'qa',lectureId:'11',lessonId:'1'},
    {mode:'offline',classId:'off',enabled:true,tenantId:'qa',campus:'검수관',schedule:'토',lectureIds:['11']}]}

describe('정규반 최초 등록 명단 작업자',()=>{
  const db=new PGlite()
  const withClient=fn=>fn(db)
  const rows=async sql=>(await db.query(sql)).rows
  const states=async()=>rows(`SELECT student_key,j.state,attempts FROM regular27.roster_jobs j
    JOIN regular27.registrations r ON r.id=j.registration_id ORDER BY student_key`)
  const onsite=async(index,when=january)=>confirmOnsite(db,randomUUID(),{
    classId:(await adminBoard(db)).classes[0].classId,student:{name:'검수 현강 '+index,studentPhone:'0100000300'+index},
    checkedBy:'검수',evidence:{kind:'roster',reference:'가상 명단'},
  },when)
  let dbName, f
  before(async()=>{
    for(const file of ['001_initial.sql','002_billing.sql','003_lms.sql','004_discord.sql','005_welcome.sql','006_recovery.sql','007_admin_edits.sql','008_manual_lms.sql','009_external_paid.sql','017_roster_writes.sql'])
      await db.exec(readFileSync(new URL('../db/regular/'+file,import.meta.url),'utf8'))
    dbName=(await rows('SELECT current_database() AS name'))[0].name
  })
  after(async()=>db.close())
  beforeEach(async()=>{
    await db.exec('TRUNCATE regular27.students CASCADE')
    await db.query('UPDATE regular27.intake SET roster_imported_at=NULL,next_number=8,offer=$1',[JSON.stringify(sale)])
    f=fixture()
    for(let i=1;i<=7;i++){
      const key='R27-00'+i,name='검수 기존 '+i
      f.all.push([key,name,'0100000100'+i,'','2027년 1월','명단 확인'])
      f.month.push([key,name,'미확인'])
    }
    assert.equal((await run(['seed-january',dbName],enabled,{withClient,api:f.api})).imported,7)
  })
  async function cycles(count,patch={}){
    const stop=new AbortController()
    const delays=[]
    const result=await run(['worker',dbName],enabled,{withClient,api:f.api,
      signal:AbortSignal.any([stop.signal,AbortSignal.timeout(10000)]),
      pause:async ms=>{delays.push(ms);if(delays.length===count)stop.abort()},...patch})
    assert.deepEqual(result,{stopped:true})
    assert.equal(delays.length,count)
    return delays
  }

  it('반복 실행은 둘 다 켜야 하며 잘못 연결된 DB·다른 시트·고정 탭은 Google 요청 전에 차단한다',async()=>{
    const deps={withClient,api:f.api}
    const calls=f.calls()
    const command=['worker',dbName]
    await assert.rejects(run(command,env,deps),/SHEETS_DISABLED/)
    await assert.rejects(run(command,{...enabled,REGULAR27_SHEETS_LOOP_ENABLED:'false'},deps),/LOOP_DISABLED/)
    await assert.rejects(run([...command,'unexpected'],enabled,deps),/INVALID_COMMAND/)
    await assert.rejects(run(['worker','other_db'],enabled,deps),/DATABASE_MISMATCH/)
    for(const name of ['GOOGLE_SHEET_ID','DAECHION_SHEETS_SPREADSHEET_ID','DAECHION_ORDER_SHEETS_SPREADSHEET_ID'])
      await assert.rejects(run(command,{...enabled,[name]:target.spreadsheetId},deps),/SHEETS_DISABLED/)
    await assert.rejects(run(command,{...enabled,REGULAR27_SHEET_ID:target.spreadsheetId+'_other'},deps),/ROSTER_FILE_MISMATCH/)
    await assert.rejects(run(command,{...enabled,REGULAR27_MONTH_GIDS:'{"2027-01":84}'},deps),/ROSTER_FILE_MISMATCH/)
    for(const raw of ['invalid','{"2027-02":84}','{"2027-01":0}','{"2027-01":83,"2027-02":83}'])
      await assert.rejects(run(command,{...enabled,REGULAR27_MONTH_GIDS:raw},deps),/INVALID_ROSTER_TARGETS/)
    assert.equal(f.calls(),calls)
  })

  it('반복 실행 전에 열 제목만 읽고, 빠진 월과 잘못된 탭을 구별하며 작업을 선점하지 않는다',async()=>{
    const paths=[]
    const api={async call(method,path){
      assert.equal(method,'GET')
      paths.push(path)
      if(path.includes('?fields='))return f.api.call(method,path)
      const ranges=new URLSearchParams(path.split('?')[1]).getAll('ranges')
      assert.deepEqual(ranges,["'전체 학생 명단'!A2:L2","'2027년 1월'!A2:L2"])
      return {spreadsheetId:target.spreadsheetId,valueRanges:ranges.map((range,i)=>({range,values:[(i?f.month:f.all)[0]]}))}
    }}
    const check=()=>run(['check',dbName],env,{withClient,api})
    assert.deepEqual(await check(),{roster:'checked',months:['2027-01'],missingMonths:[]})
    await onsite(1,february)
    assert.deepEqual(await check(),{roster:'missing-month',months:['2027-01'],missingMonths:['2027-02']})
    assert.equal(paths.length,4)
    f.month[0][2]='변경된 열'
    await assert.rejects(check(),/ROSTER_LAYOUT_MISMATCH/)
    f.info[1].title='다른 월'
    await assert.rejects(check(),/ROSTER_LAYOUT_MISMATCH/)
    assert.equal(paths.length,7)
    assert.equal(f.writes.length,0)
    assert.deepEqual(await states(),[{student_key:'R27-008',state:'pending',attempts:0}])
  })

  it('조회가 다섯 번 실패하면 그 건만 멈추고 명시적으로 재개하기 전까지 전송하지 않는다',async()=>{
    await onsite(1)
    const due=()=>db.query("UPDATE regular27.roster_jobs SET next_try=now() WHERE state='pending'")
    f.flags.readFailure=true
    for(let i=0;i<5;i++){
      await due()
      await cycles(1)
    }
    assert.deepEqual(await states(),[{student_key:'R27-008',state:'review',attempts:5}])
    assert.equal(f.writes.length,0)
    f.flags.readFailure=false
    await onsite(2)
    await cycles(2)
    assert.deepEqual(f.month.slice(8).map(r=>r[0]),['R27-009'])
    assert.deepEqual(await run(['recheck',dbName,'R27-008'],env,{withClient}),{requeued:1})
    await cycles(2)
    assert.deepEqual(f.month.slice(8).map(r=>r[0]),['R27-009','R27-008'])
    assert.equal(f.writes.length,2)
  })

  it('자동 원본을 다시 숨기면 쓰기 전의 대기 건은 5회가 지나도 각각 한 번만 반영된다',async()=>{
    await onsite(1)
    await cycles(1)
    let visible=true
    const api={async call(method,path,body){
      if(visible)assert.ok(method==='GET' && path.includes('fields='))
      const result=await f.api.call(method,path,body)
      if(visible)for(const s of result.sheets)if(s.properties.sheetId===270017)
        s.properties={...s.properties,hidden:false}
      return result
    }}
    const due=()=>db.query("UPDATE regular27.roster_jobs SET next_try=now() WHERE state='pending'")
    await onsite(2)
    await onsite(3)
    for(let i=0;i<6;i++){
      await due()
      await cycles(2,{api})
    }
    assert.deepEqual((await states()).map(r=>[r.state,r.attempts]),[['synced',1],['pending',6],['pending',6]])
    assert.equal(f.writes.length,1)
    visible=false
    await due()
    await cycles(3,{api})
    assert.deepEqual((await states()).map(r=>r.state),['synced','synced','synced'])
    assert.deepEqual(f.month.slice(8).map(row=>row[0]).sort(),['R27-008','R27-009','R27-010'])
    assert.equal(f.writes.length,3)
  })

  it('시트 쓰기 후 원본이 노출된 경우 재확인 전까지 추가 쓰기를 하지 않는다',async()=>{
    await onsite(1)
    const api={async call(method,path,body){
      const result=await f.api.call(method,path,body)
      for(const s of result.sheets??[])if(s.properties.sheetId===270017)
        s.properties={...s.properties,hidden:false}
      return result
    }}
    await cycles(1,{api})
    assert.deepEqual(await rows('SELECT state,write_started FROM regular27.roster_jobs'),
      [{state:'review',write_started:true}])
    await cycles(1)
    assert.equal((await states())[0].state,'review')
    await run(['recheck',dbName,'R27-008'],env,{withClient})
    await cycles(1)
    assert.equal((await states())[0].state,'synced')
    assert.equal(f.writes.length,1)
  })

  it('웹 첫 결제와 현장 명단 확정을 차례로 반영하고 기존 7명과 미납 건은 변경하지 않는다',async t=>{
    t.mock.method(Date,'now',()=>february)
    const original=structuredClone([f.all,f.month])
    const submit=async n=>{
      const data={student:{name:'검수 온라인 '+n,studentPhone:'0100000400'+n},classId:'online',
        payerPhone:'01000006001',noticePhone:'01000007001'}
      const quote=await previewWeb(db,data)
      return registerWeb(db,randomUUID(),data,quote.snapshot,{productId:sale.productId,version:sale.revision,agreed:true})
    }
    const {id}=await submit(1)
    const provider={accountId:'qa',send:async()=> 'SENT',
      read:async billId=>({state:'F',billId,amountWon:11000,paidAt:'2027-01-31T14:59:59Z'})}
    assert.equal(await sendNextBill(db,provider,{studentKey:'R27-008',registrationId:id}),'sent')
    await db.query("UPDATE regular27.bills SET reserved_at='2027-01-31T14:00:00Z',next_check=now()")
    assert.equal(await pollNextPayment(db,provider,{all:true}),'paid')
    await onsite(2)
    await submit(3)
    assert.deepEqual(await cycles(3),[7000,7000,10000])
    assert.deepEqual(await states(),[
      {student_key:'R27-008',state:'synced',attempts:1},{student_key:'R27-009',state:'synced',attempts:1}])
    assert.deepEqual([f.all.slice(0,8),[f.month[0].slice(0,12),...f.month.slice(1,8)]],original)
    assert.deepEqual(f.month[0].slice(12),['알림톡 수신 번호','실제 수납액(원)','수납일'])
    assert.deepEqual(f.month.slice(8).map(row=>row.slice(0,8)).sort(),[
      ['R27-008','검수 온라인 1','온라인','온라인',10000,'발송 완료','확인','관리자 화면 참조'],
      ['R27-009','검수 현강 2','현강','검수관 · 토',24000,'홈페이지 청구 없음','미확인','관리자 화면 참조']])
    assert.equal(f.all.length,10)
    assert.doesNotMatch(JSON.stringify(f.writes),/01000006001|01000007001/)
    assert.deepEqual(await cycles(1),[10000])
    assert.equal(f.writes.length,2)
    assert.deepEqual(await rows('SELECT phase FROM regular27.bills'),[{phase:'paid'}])
    assert.deepEqual(await rows('SELECT DISTINCT state FROM regular27.lms_jobs'),[{state:'pending'}])
  })

  it('누락된 월과 수동으로 만든 충돌 행은 다음 학생의 반영을 막지 않는다',async t=>{
    const warnings=[]
    t.mock.method(console,'warn',value=>warnings.push(JSON.parse(value)))
    await onsite(1,february)
    await onsite(2)
    await onsite(3)
    f.month.push(['R27-009','담당자 입력'])
    await cycles(4)
    assert.deepEqual(warnings,[{roster:'missing-month',months:['2027-02']}])
    assert.deepEqual(await states(),[
      {student_key:'R27-008',state:'pending',attempts:0},{student_key:'R27-009',state:'review',attempts:1},
      {student_key:'R27-010',state:'synced',attempts:1}])
    assert.deepEqual(f.month[8],['R27-009','담당자 입력'])
    assert.equal(f.writes.length,1)
  })

  it('DB 재연결·Google 응답 유실·작업자 재시작을 거쳐도 같은 학생을 한 번만 기록한다',async t=>{
    const errors=[]
    t.mock.method(console,'error',value=>errors.push(value))
    await onsite(1)
    await onsite(2)
    let connects=0
    f.flags.lostReply=true
    await cycles(2,{withClient:fn=>{
      if(!connects++)throw Error('private details')
      return fn(db)
    }})
    assert.deepEqual(errors,['REGULAR_ROSTER_STEP_FAILED'])
    assert.equal(f.writes.length,1)
    f.flags.lostReply=false
    await db.query("UPDATE regular27.roster_jobs SET next_try=now()-interval '1 minute',lease=$1 WHERE attempts=1",[randomUUID()])
    await cycles(3)
    assert.equal(f.writes.length,2)
    assert.equal(f.month.length,10)
    assert.equal(f.all.length,10)
    assert.deepEqual((await states()).map(r=>r.state),['synced','synced'])
    assert.deepEqual(await run(['sync-one',dbName],enabled,{withClient,api:f.api}),{status:'empty'})
  })

  it('중지 신호가 오면 진행 중인 쓰기의 결과만 확인하고 다음 학생은 대기시킨다',async()=>{
    await onsite(1)
    await onsite(2)
    const stop=new AbortController()
    const api={async call(method,path,body){
      if(method==='POST')stop.abort()
      return f.api.call(method,path,body)
    }}
    await cycles(0,{api,signal:stop.signal})
    assert.equal(f.writes.length,1)
    assert.deepEqual((await states()).map(r=>r.state).sort(),['pending','synced'])
    await cycles(2)
    assert.equal(f.writes.length,2)
  })
})

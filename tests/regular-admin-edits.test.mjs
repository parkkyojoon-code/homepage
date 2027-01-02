import {test,describe,before,after,beforeEach} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {PGlite} from '@electric-sql/pglite'
import {fixture,target} from '../.regular-build/tests/regular-fixture.js'
import {regularAdmin} from '../.regular-build/lib/regular/admin-http.js'
import {syncOne} from '../.regular-build/lib/regular/worker.js'
import {issueDiscord,openDiscord} from '../.regular-build/lib/regular/discord-store.js'
import {requestDiscordReissue} from '../.regular-build/lib/regular/discord-reissue.js'
import {sendNextBill} from '../.regular-build/lib/regular/billing.js'

const origin='https://regular.example.test',url=origin+'/api/admin/regular'
const student={name:'검수학생',studentPhone:'01000000101',guardianPhone:'01000000102'}
const roster={kind:'roster',reference:'명단 6번'}
const receipt={kind:'receipt',reference:'별도 영수증',amount:372000,paidOn:'2026-12-30'}
const noticePhone='01000000103'
const sale={productId:'operon-2027',year:2027,revision:randomUUID(),visible:true,webPublished:true,
  onlineTuition:400000,offlineTuition:800000,textbookFee:39000,sections:[
    {classId:'online',enabled:true,mode:'online',tenantId:'fixture',lectureId:'100',lessonId:'101'},
    {classId:'il',enabled:true,mode:'offline',tenantId:'fixture',campus:'일산',schedule:'토요일',lectureIds:['100']},
  ]}

describe('실장님 직접 등록과 확인 후 수정',()=>{
  const db=new PGlite(),ports={enabled:true,origin,authed:async()=>true,run:fn=>fn(db)}
  const rows=async(sql,args)=>(await db.query(sql,args)).rows
  let f,scope,form,id,targets
  const call=(method,body,key=randomUUID(),expected=200,settings=ports,at=origin)=>regularAdmin(new Request(
    url+(method==='GET'&&body?'?id='+body:''),{method,headers:{origin:at,'Content-Type':'application/json','Idempotency-Key':key},
      ...(method==='GET'?{}:{body:JSON.stringify(body)})}),settings).then(async r=>{
        const data=await r.json()
        assert.equal(r.status,expected,data.error??'HTTP')
        return data
      })
  const change=(more={},version=0)=>({id,version,student,noticePhone,checkedBy:'담당자',
    evidence:receipt,reason:'영수증 대조',acknowledged:true,...more})
  const sync=()=>syncOne(db,f.api,targets)
  const rosterJob=async()=> (await rows('SELECT * FROM regular27.roster_jobs'))[0]

  before(async()=>{
    for(const name of ['001_initial','002_billing','003_lms','004_discord','005_welcome','006_recovery','007_admin_edits','008_manual_lms','009_external_paid','017_roster_writes','019_notice_holds'])
      await db.exec(readFileSync(new URL('../db/regular/'+name+'.sql',import.meta.url),'utf8'))
  })
  after(()=>db.close())
  beforeEach(async t=>{
    t.mock.timers.enable({apis:['Date'],now:Date.parse('2027-02-01T00:00:00+09:00')})
    await db.exec('TRUNCATE regular27.students CASCADE')
    await db.query('UPDATE regular27.intake SET next_number=8,roster_imported_at=now(),offer=$1,roster_file=$2,master_gid=0,january_gid=83',
      [JSON.stringify(sale),target.spreadsheetId])
    const board=await call('GET')
    form={student,noticePhone,classId:board.onlineClass.classId,evidence:roster,checkedBy:'담당자'}
    assert.equal(board.classes.length,1)
    const registered=await call('POST',form,randomUUID(),201)
    id=registered.registration.id
    scope={studentKey:registered.registration.studentKey,registrationId:id}
    const {month}=registered.registration
    f=fixture(12)
    targets=Object.fromEntries(f.months.map((_,i)=>['2027-'+String(i+1).padStart(2,'0'),{...target,monthGid:83+i}]))
    f.month=f.months[Number(month.slice(-2))-1]
  })
  test('온라인 명단 확정, 수납과 연락처 정정, 시트 응답 유실 후 비고·수식·기준금액 보존',async()=>{
    assert.equal((await call('GET',id)).noticePhone,noticePhone)
    assert.equal((await rows('SELECT * FROM regular27.discord_eligible')).length,1)
    assert.equal(await sendNextBill(db,{accountId:'test',send:assert.fail},scope),'empty')
    assert.equal(await sync(),'synced')
    assert.deepEqual(f.month[1].slice(12,15),[noticePhone,'',''])
    f.all[1][11]='전체 명단 메모'
    f.month[1][11]='현장 메모'
    const name='정정학생',phone='01000000333',newPhone='01000000444'
    const key=randomUUID(),data=change({student:{name,studentPhone:phone,guardianPhone:null},noticePhone:newPhone})
    const oldMonth=f.month[1]
    const priorFormula=f.inputs.get(oldMonth)[1]
    assert.deepEqual(await call('PATCH',data,key),{ok:true,duplicate:false})
    assert.deepEqual(await call('PATCH',data,key),{ok:true,duplicate:true})
    await call('PATCH',{...data,reason:'다른 사유'},key,409)
    await call('PATCH',change(),randomUUID(),409)
    assert.equal((await rosterJob()).previous_entry.studentName,student.name)
    f.flags.lostReply=true
    assert.equal(await sync(),'pending')
    assert.ok((await rosterJob()).previous_entry)
    f.flags.lostReply=false
    await db.query('UPDATE regular27.roster_jobs SET next_try=now()')
    assert.equal(await sync(),'synced')
    assert.equal((await rosterJob()).previous_entry,null)
    assert.deepEqual(f.all[1].slice(1,4),[name,phone,''])
    assert.equal(f.all[1][5],'별도 수납')
    assert.equal(f.month[1][1],name)
    assert.equal(f.month[1][4],400000)
    assert.equal(f.month[1][6],'확인')
    assert.deepEqual(f.month[1].slice(11,15),['현장 메모',newPhone,372000,receipt.paidOn])
    assert.deepEqual(f.inputs.get(oldMonth)[1],priorFormula)
    assert.equal(f.all[1][11],'전체 명단 메모')
    assert.equal((await rows('SELECT * FROM regular27.admin_edits')).length,1)
    const detail=await call('GET',id)
    assert.deepEqual(detail.evidence,receipt)
    assert.equal(detail.version,1)
    await call('PATCH',{...data,evidence:roster,version:1})
    assert.equal(await sync(),'synced')
    assert.deepEqual(f.month[1].slice(12,15),[newPhone,'',''])
    assert.equal(f.month[1][6],'미확인')
    assert.equal(f.month.length,2)
    assert.equal((await rows('SELECT * FROM regular27.lms_jobs')).length,1)
    assert.equal((await rows('SELECT * FROM regular27.bills')).length,0)
  })
  test('같은 연락처·오래된 수정본·권한 없는 요청·임의 수납 수정은 거절',async()=>{
    const wrong={...ports,authed:async()=>false}
    await call('GET',id,randomUUID(),401,wrong)
    await call('PATCH',change(),randomUUID(),401,wrong)
    await call('PATCH',change(),randomUUID(),403,ports,'https://foreign.example')
    await call('PATCH',change({evidence:undefined}),randomUUID(),400)
    await call('PATCH',change({reason:''}),randomUUID(),400)
    await call('PATCH',change({noticePhone:'0101'}),randomUUID(),400)
    await call('PATCH',change({acknowledged:false}),randomUUID(),400)
    await call('PATCH',change({evidence:{...receipt,paidOn:'2999-01-01'}}),randomUUID(),400)
    await call('PATCH',change({tuition:1}),randomUUID(),400)
    await db.query("INSERT INTO regular27.students(student_key,name,guardian_phone,preexisting) VALUES('R27-001','기존','01000002222',true)")
    await call('PATCH',change({student:{...student,studentPhone:'01000002222'}}),randomUUID(),409)
    const board=await call('GET')
    assert.ok(!JSON.stringify(board).includes(student.studentPhone))
    assert.equal((await call('GET',id)).version,0)
    assert.equal((await rows('SELECT * FROM regular27.admin_edits')).length,0)
  })
  test('알림톡 번호 정정 시 미사용 링크·기존 세션·예약은 무효화하고 자동 재발송하지 않음',async()=>{
    const {token}=await issueDiscord(db,id,scope.studentKey,false)
    await openDiscord(db,token)
    await requestDiscordReissue(db,{sheetId:target.spreadsheetId},{name:student.name,studentPhone:student.studentPhone})
    await call('PATCH',change({evidence:roster,noticePhone:student.guardianPhone}))
    await assert.rejects(openDiscord(db,token))
    assert.equal((await rows('SELECT * FROM regular27.discord_sessions')).length,0)
    assert.equal((await rows('SELECT state FROM regular27.discord_reissues'))[0].state,'cancelled')
    assert.equal((await rows('SELECT * FROM regular27.welcome_messages')).length,0)
    assert.equal(await sync(),'synced')
    assert.equal(f.month[1][12],student.guardianPhone)
  })
  test('시트 또는 대치온 작업이 이미 시작됐을 때 같은 학생을 동시에 수정하지 않음',async()=>{
    await db.query("UPDATE regular27.roster_jobs SET lease=$1",[randomUUID()])
    await call('PATCH',change(),randomUUID(),409)
    await db.query('UPDATE regular27.roster_jobs SET lease=NULL')
    await db.query("UPDATE regular27.lms_jobs SET state='running',lease=$1,lease_until=now()+interval '1 minute'",[randomUUID()])
    await call('PATCH',change(),randomUUID(),409)
    assert.equal((await call('GET',id)).version,0)
  })
  test('수납액 계산이 한 번 늦어도 첫 안내 번호 정정과 명단 반영을 막지 않는다',async()=>{
    assert.equal(await sync(),'synced')
    await call('PATCH',change())
    let delayed=0
    const api={async call(method,path,body){
      const result=await f.api.call(method,path,body)
      if(method==='GET' && path.includes('values:batchGet') && f.history.length===3 && ++delayed===1)
        result.valueRanges[1].values[1][13]=''
      return result
    }}
    assert.equal(await syncOne(db,api,targets),'synced')
    assert.equal(delayed,2)
    assert.equal(f.writes.length,2)
    assert.equal((await rosterJob()).write_started,false)
    await call('PATCH',change({noticePhone:student.studentPhone},1))
    assert.equal(await sync(),'synced')
    assert.deepEqual(f.month[1].slice(12),[student.studentPhone,receipt.amount,receipt.paidOn])
    assert.equal((await rows('SELECT * FROM regular27.discord_pauses')).length,0)
  })
  test('첫 조회 다섯 번만 실패한 경우에도 수신자 정정 후 수정한 번호만 기록한다',async()=>{
    f.flags.readFailure=true
    for(let n=0;n<5;n++){
      await db.query('UPDATE regular27.roster_jobs SET next_try=now()')
      assert.equal(await sync(),n===4?'review':'pending')
    }
    assert.equal(f.writes.length,0)
    assert.equal((await rosterJob()).write_started,false)
    const corrected='01000000999'
    await call('PATCH',change({noticePhone:corrected,evidence:roster}))
    f.flags.readFailure=false
    assert.equal(await sync(),'synced')
    assert.equal(f.month[1][12],corrected)
    assert.ok(!JSON.stringify(f.writes).includes(noticePhone))
  })
  test('POST 응답 유실 후 재조회가 실패해도 이미 쓴 명단은 재대조 전 정정하지 않는다',async()=>{
    f.flags.lostReply=true
    assert.equal(await sync(),'pending')
    assert.equal((await rosterJob()).write_started,true)
    f.flags.readFailure=true
    await db.query('UPDATE regular27.roster_jobs SET next_try=now()')
    assert.equal(await sync(),'pending')
    assert.equal((await rosterJob()).write_started,true)
    await call('PATCH',change(),randomUUID(),409)
    f.flags.readFailure=f.flags.lostReply=false
    await db.query('UPDATE regular27.roster_jobs SET next_try=now()')
    assert.equal(await sync(),'synced')
    assert.equal((await rosterJob()).write_started,false)
    assert.equal(f.writes.length,1)
  })
  test('시트 조회 중 임대가 끝나면 쓰기 요청을 하지 않는다',async()=>{
    const api={async call(...args){
      await db.exec("UPDATE regular27.roster_jobs SET next_try=clock_timestamp()-interval '1 second'")
      return f.api.call(...args)
    }}
    assert.equal(await syncOne(db,api,targets),'pending')
    assert.equal(f.writes.length,0)
    assert.equal((await rosterJob()).write_started,false)
  })
  test('두 번 정정해도 명단 한 줄 유지, 시트에서 변경한 금액은 덮어쓰지 않음',async()=>{
    assert.equal(await sync(),'synced')
    await call('PATCH',change())
    const updated={...receipt,amount:330000}
    await call('PATCH',change({evidence:updated},1))
    assert.equal(await sync(),'synced')
    assert.equal(f.month[1][13],330000)
    f.month[1][13]=999999
    await call('PATCH',change({},2))
    assert.equal(await sync(),'review')
    assert.equal(f.month[1][13],999999)
    assert.equal(f.month.length,2)
  })
})

import {test} from 'node:test'
import assert from 'node:assert/strict'
import {publishRoster, type RosterEntry} from '../lib/regular/sheets'
import {fixture,entry,target,otherId} from './regular-fixture'

const before:RosterEntry={...entry,mode:'online',tuition:400000,classLabel:'온라인',managedLms:true}
const after:RosterEntry={...before,studentName:'정정 학생',studentPhone:'01000005555',guardianPhone:null,paid:true}
type Book=ReturnType<typeof fixture>
async function inserted(){
  const f=fixture()
  assert.equal(await f.publish(before),'synced')
  return f
}
const edit=(f:Book,next=after,old=before)=>publishRoster(f.api,target,next,old)

test('현장 온라인 접수 수정은 별도로 정렬된 두 명단의 해당 학생만 갱신하고 수식·메모를 보존한다',async()=>{
  const f=await inserted()
  const student=f.all[1], month=f.month[1]
  student[11]='공통 메모'
  month[11]='1월 메모'
  month[7]='수동 확인'
  const formulas=[f.inputs.get(student)![10],f.inputs.get(month)![1]]
  const other=['R27-003','다른 학생','01000000003']
  f.all.splice(1,0,[...other])
  f.month.push(['R27-003','다른 학생'])
  assert.equal(await edit(f),'synced')
  assert.deepEqual(f.all[1],other)
  assert.deepEqual(student.slice(0,6),[entry.studentKey,after.studentName,after.studentPhone,'','2027년 1월','별도 수납'])
  assert.deepEqual(month.slice(0,8),[entry.studentKey,after.studentName,'온라인','온라인',400000,'홈페이지 청구 없음','확인','수동 확인'])
  assert.deepEqual([student[11],month[11]],['공통 메모','1월 메모'])
  assert.deepEqual([f.inputs.get(student)![10],f.inputs.get(month)![1]],formulas)
  assert.ok(f.writes[1].every(r=>!r.updateCells))
  assert.deepEqual(f.history[2].slice(0,7),[entry.studentKey,entry.studentKey+'#2',after.studentName,after.studentPhone,'','별도 수납','확인'])
  assert.equal(await edit(f),'synced')
  assert.equal(f.writes.length,2)
  assert.equal(await edit(f,{...after,paid:false},after),'synced')
  assert.deepEqual([student[5],month[6]],['명단 확인','미확인'])
})

test('홈페이지 결제 건은 학생·보호자 정정 후에도 결제 내역을 그대로 보존한다',async()=>{
  const f=fixture()
  const web:RosterEntry={...before,source:'web',paid:true}
  const revised={...web,studentName:'=수정',guardianPhone:'01000009000'}
  assert.equal(await f.publish(web),'synced')
  assert.equal(await edit(f,revised,web),'synced')
  assert.equal(f.month[1][1],revised.studentName)
  assert.equal(f.all[1][3],revised.guardianPhone)
  assert.equal(f.all[1][5],'홈페이지 결제')
  assert.deepEqual(f.month[1].slice(4,7),[400000,'발송 완료','확인'])
  assert.deepEqual(f.inputs.get(f.history[2])![2],{userEnteredValue:{stringValue:revised.studentName}})
  assert.ok(!f.inputs.get(f.all[1])![1].userEnteredValue?.formulaValue?.includes(revised.studentName))
  assert.equal(await edit(f,{...revised,paid:false},revised),'review')
  assert.equal(f.writes.length,2)
})

test('수정 후 응답이 유실되거나 조회 수식이 늦어져도 재조회만 하고 다시 쓰지 않는다',async()=>{
  for(const delayed of [true,false]){
    const f=await inserted()
    f.flags.lostReply=!delayed
    f.flags.delayLookup=delayed
    await assert.rejects(edit(f),{message:delayed?'REGULAR_ROSTER_READ_UNCONFIRMED':'REGULAR_ROSTER_WRITE_UNCONFIRMED'})
    f.flags.lostReply=false
    if(delayed)await assert.rejects(edit(f),/REGULAR_ROSTER_READ_UNCONFIRMED/)
    f.month[1][1]=after.studentName
    assert.equal(await edit(f),'synced')
    assert.deepEqual([f.writes.length,f.all.length,f.month.length],[2,2,2])
  }
  const f=await inserted()
  f.flags.silentlyLost=true
  assert.equal(await edit(f),'review')
})

test('행이 없거나 참조·식별자·직접 입력이 충돌하면 기존 데이터를 건드리지 않는다',async()=>{
  for(const change of [
    (f:Book)=>{f.all.pop(); f.month.pop(); f.ranges.length=0},
    (f:Book)=>{f.ranges.pop()},
    (f:Book)=>{f.ranges[0].range={sheetId:target.masterGid}},
    (f:Book)=>{f.ranges[1].namedRangeId+='changed'},
    (f:Book)=>{f.month.push([...f.month[1]])},
    (f:Book)=>{f.all.push(['R27-009','중복','',after.studentPhone])},
    (f:Book)=>{f.all[1][5]='담당자 기록'},
    (f:Book)=>{f.all[1][3]='01011112222'},
    (f:Book)=>{f.month[1][6]='확인'},
    (f:Book)=>{f.inputs.get(f.month[1])![1]={userEnteredValue:{stringValue:before.studentName}}},
    (f:Book)=>{f.inputs.get(f.all[1])![2]={userEnteredValue:{formulaValue:'=A1'}}},
  ]){
    const f=await inserted()
    change(f)
    assert.equal(await edit(f),'review')
    assert.equal(f.writes.length,1)
  }
  const f=await inserted()
  for(const patch of [{id:otherId},{studentKey:'R27-009'},{month:'2027-02'},{classLabel:'다른 반'},{tuition:1},{studentPhone:''}])
    assert.equal(await edit(f,after,{...before,...patch}),'review')
  assert.equal(f.writes.length,1)
})

test('마지막 조회 시점에 행이 바뀌면 다른 학생에게 쓰지 않는다',async()=>{
  const f=await inserted()
  const shifted={async call(...args:Parameters<typeof f.api.call>){
    if(args[1].includes('userEnteredValue')) f.all.splice(1,0,['R27-003','다른 학생'])
    return f.api.call(...args)
  }}
  assert.equal(await publishRoster(shifted,target,after,before),'review')
  assert.equal(f.writes.length,1)
  assert.equal(f.all[2][1],before.studentName)
})

test('마지막 조회 뒤 두 탭을 정렬해도 수납액·연락처는 같은 관리번호에만 반영된다',async()=>{
  const f=fixture()
  const initial={...before,paid:true,noticePhone:'01000005555',paidAmount:839000,paidOn:'2027-01-03'}
  const next={...after,paid:false,noticePhone:'01000006666',paidAmount:null,paidOn:null}
  const other={...before,studentKey:'R27-009',id:otherId,studentName:'학생2',studentPhone:'01000007890',
    guardianPhone:null,noticePhone:'01000007890',paid:true,paidAmount:123000,paidOn:'2027-01-04'}
  assert.equal(await f.publish(initial),'synced')
  assert.equal(await f.publish(other),'synced')
  const original=structuredClone([f.all[2],f.month[2]])
  const shifted={async call(...args:Parameters<typeof f.api.call>){
    if(args[0]==='POST'){
      for(const rows of [f.all,f.month]) [rows[1],rows[2]]=[rows[2],rows[1]]
      // No address targeting a user row, no second write of the receipt.
      const {requests}=args[2] as {requests:Book['writes'][number]}
      assert.ok(requests.every(r=>!r.updateCells))
      assert.equal(requests.filter(r=>r.appendCells).length,1)
    }
    return f.api.call(...args)
  }}
  assert.equal(await publishRoster(shifted,target,next,initial),'synced')
  assert.deepEqual([f.all[1],f.month[1]],original)
  assert.equal(f.all[2][2],next.studentPhone)
  assert.equal(f.month[2][6],'미확인')
  assert.deepEqual(f.month[2].slice(12),[next.noticePhone,'',''])
  assert.equal(f.writes.length,3)
  assert.equal(await edit(f,next,initial),'synced')
  assert.equal(f.writes.length,3)
})

test('수납액과 수납 상태의 일괄 쓰기에 실패하면 둘 다 그대로 두고 상세정보 수동 변경 시 보류한다',async()=>{
  const f=fixture()
  const initial={...before,paid:true,noticePhone:'01000005555',paidAmount:839000,paidOn:'2027-01-03'}
  const next={...initial,paid:false,paidAmount:null,paidOn:null}
  assert.equal(await f.publish(initial),'synced')
  const fail={async call(...args:Parameters<typeof f.api.call>){
    if(args[0]==='POST') throw Error('가상 장애')
    return f.api.call(...args)
  }}
  for(let n=0;n<5;n++)await assert.rejects(publishRoster(fail,target,next,initial),/WRITE_UNCONFIRMED/)
  assert.equal(f.month[1][6],'확인')
  assert.equal(f.month[1][13],839000)
  f.month[1][13]=999999
  assert.equal(await edit(f,next,initial),'review')
  assert.equal(f.month[1][6],'확인')
  assert.equal(f.writes.length,1)
})

test('같은 학생의 수기 전체 명단을 보존하고 수납액과 안내 번호를 월별 명단에만 자동 반영한다',async()=>{
  const f=fixture()
  const initial={...before,paid:true,noticePhone:entry.studentPhone}
  const prior=[entry.studentKey,entry.studentName,'010-0000-0008','010-0000-0028','2027년 1월',
    '별도 수납','있음','','완료','연결','입력됨','담당자 메모']
  f.all.push([...prior])
  assert.equal(await f.publish(initial),'synced')
  assert.ok(f.ranges.some(m=>m.namedRangeId==='regular_staff_R27_008' && m.name==='regular_student_R27_008'))
  const next={...initial,paidAmount:439000,paidOn:'2027-01-03',noticePhone:'01000005555'}
  f.all.splice(1,0,['R27-003','다른 학생','01000000003'])
  f.flags.lostReply=true
  await assert.rejects(edit(f,next,initial),/WRITE_UNCONFIRMED/)
  f.flags.lostReply=false
  assert.equal(await edit(f,next,initial),'synced')
  assert.deepEqual(f.all[2],prior)
  assert.deepEqual(f.month[1].slice(12),[next.noticePhone,next.paidAmount,next.paidOn])
  assert.equal(f.history.length,3)
  assert.equal(f.writes.length,2)
  assert.ok(f.writes.flat().every(change=>change.appendCells?.sheetId!==target.masterGid &&
    change.updateCells?.start?.sheetId!==target.masterGid))
})

test('수기 행의 정보가 바뀌면 담당자 대조 후 월별 반영을 재개하고 과거 표식 누락도 복구한다',async()=>{
  for(const legacy of [false,true]){
    const f=fixture()
    const initial={...before,noticePhone:entry.studentPhone}
    const next={...initial,studentPhone:'01000005555',paid:true,paidAmount:439000,paidOn:'2027-01-03'}
    const prior=[entry.studentKey,entry.studentName,entry.studentPhone,entry.guardianPhone!,'2027년 1월','명단 확인']
    f.all.push([...prior])
    assert.equal(await f.publish(initial),'synced')
    if(legacy)f.ranges.splice(f.ranges.findIndex(m=>m.namedRangeId.startsWith('regular_staff_')),1)
    assert.equal(await edit(f,next,initial),'review')
    assert.deepEqual(f.all[1],prior)
    f.all[1][5]='별도 수납'
    assert.equal(await edit(f,next,initial),'review')
    f.all[1][2]=next.studentPhone
    if(legacy){
      // Even if the rendered row already matches, the verified source must
      // also advance. Keep the monthly formulas intact in this simulation.
      f.month[1][6]='확인'
      f.month[1][13]=next.paidAmount
      f.month[1][14]=next.paidOn
    }
    assert.equal(await edit(f,next,initial),'synced')
    assert.equal(await edit(f,next,initial),'synced')
    assert.equal(f.writes.length,2)
    assert.equal(f.history[2][3],next.studentPhone)
    assert.deepEqual(f.month[1].slice(12),[next.noticePhone,next.paidAmount,next.paidOn])
    assert.equal(f.ranges.filter(m=>m.namedRangeId==='regular_staff_R27_008').length,1)
  }
})

test('수기 학생 행을 연결할 때 수식·중복·변경된 수기 등록 근거를 신뢰하지 않는다',async()=>{
  for(const change of [
    (f:Book)=>{f.inputs.set(f.all[1],[{},{},{userEnteredValue:{formulaValue:'=B2'}}])},
    (f:Book)=>{f.all.push([...f.all[1]])},
    (f:Book)=>{f.all[1][5]='별도 수납'},
  ]){
    const f=fixture()
    f.all.push([entry.studentKey,entry.studentName,entry.studentPhone,entry.guardianPhone!,'2027년 1월','명단 확인'])
    change(f)
    assert.equal(await f.publish(before),'review')
    assert.equal(f.writes.length,0)
  }
  const f=await inserted()
  f.ranges.splice(f.ranges.findIndex(m=>m.namedRangeId.startsWith('regular_student_')),1)
  assert.equal(await edit(f,{...before,noticePhone:entry.studentPhone}),'review')
  assert.equal(f.writes.length,1)
})

test('첫 기록 뒤 수납액이 계속 비어 있으면 제한된 조회만 재시도하고 중복 기록 없이 확인을 요청한다',async()=>{
  const f=fixture()
  const paid={...before,paid:true,noticePhone:entry.studentPhone,paidAmount:439000,paidOn:'2027-01-03'}
  let reads=0
  const api={async call(...args:Parameters<typeof f.api.call>){
    const result=await f.api.call(...args)
    if(args[1].includes('values:batchGet') && f.history.length){
      reads++
      const ranges=result.valueRanges as {values:(number|string)[][]}[]
      ranges[1].values[1][13]=''
    }
    return result
  }}
  assert.equal(await publishRoster(api,target,paid),'review')
  assert.equal(reads,3)
  assert.equal(await f.publish(paid),'synced')
  assert.equal(f.writes.length,1)
})

test('자동 기록 원본이나 수납 상세 수식이 손상되면 정정하지 않는다',async()=>{
  for (const alter of [
    (f:Book)=>{f.history.splice(1,1)},
    (f:Book)=>{f.history.push([...f.history[1]])},
    (f:Book)=>{f.history[1][1]='R27-009#1'},
    (f:Book)=>{f.history[1][2]='다른 학생'},
    (f:Book)=>{f.inputs.get(f.month[1])![13]={userEnteredValue:{formulaValue:'=0'}}},
    (f:Book)=>{f.month[0][12]='기타'},
  ]){
    const f=await inserted()
    alter(f)
    assert.equal(await edit(f),'review')
    assert.equal(f.writes.length,1)
  }
})

test('기존 방식의 자동 행은 직접 덮어쓰지 않고 운영자가 두 탭에서 대조한 뒤에만 확인한다',async()=>{
  const f=await inserted()
  f.history.splice(1)
  f.ranges.splice(f.ranges.findIndex(m=>m.name.startsWith('regular_log_')),1)
  const master=f.all[1], month=f.month[1]
  for(const i of [1,2,3,5])f.inputs.get(master)![i]={}
  for(const i of [6,12,13,14])f.inputs.get(month)![i]={}
  assert.equal(await edit(f),'review')
  assert.equal(master[2],before.studentPhone)
  master[1]=month[1]=after.studentName
  master[2]=after.studentPhone
  master[3]=''
  master[5]='별도 수납'
  assert.equal(await edit(f),'review')
  month[6]='확인'
  assert.equal(await edit(f),'synced')
  assert.equal(f.writes.length,1)
})

test('월별 수납 열에 기존 입력이나 빈칸을 표시하는 수식이 있으면 제목을 덮어쓰지 않는다',async()=>{
  for(const existing of ['기존 수납 내역','']){
    const f=fixture()
    f.info[1].gridProperties.columnCount=18
    const row=['R27-001']
    row[12]=existing
    f.month.push(row)
    if(!existing)f.inputs.set(row,Array.from({length:13},(_,i)=>i===12?{userEnteredValue:{formulaValue:'=""'}}:{}))
    assert.equal(await f.publish(before),'review')
    assert.equal(f.writes.length,0)
  }
})

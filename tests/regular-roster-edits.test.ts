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
  assert.deepEqual(f.writes[1].map(r=>r.updateCells!.start),[
    ...[1,2,3,5].map(columnIndex=>({sheetId:target.masterGid,rowIndex:3,columnIndex})),
    {sheetId:target.monthGid,rowIndex:2,columnIndex:6},
  ])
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
  assert.deepEqual(f.inputs.get(f.all[1])![1],{userEnteredValue:{stringValue:revised.studentName}})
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

import assert from 'node:assert/strict'
import test from 'node:test'
import {studentPollMs,watchVisibleStatus} from '../.regular-build/lib/regular/visible-status.js'

test('디스코드 로그인 전과 방 개설 후에도 카드와 대치온이 처리 중이면 갱신한다',()=>{
  for (const status of ['login','confirm','ready','review']) {
    const view={status,lms:'done',card:{status:'submitted',shipping:'provided'}}
    assert.equal(studentPollMs(view),null)
    assert.equal(studentPollMs({...view,card:{status:'submitted',shipping:'pickup'}}),null)
    assert.equal(studentPollMs({...view,card:{status:'review',shipping:'pending'}}),null)
    for (const lms of ['pending','running']) assert.equal(studentPollMs({...view,lms}),30000)
    for (const [state,shipping] of [['missing','pending'],['missing','pickup'],['waiting','pickup'],
      ['submitted','incomplete'],['submitted','pending']]) {
      assert.equal(studentPollMs({...view,card:{status:state,shipping}}),30000)
    }
  }
  for (const status of ['checking','creating']) assert.equal(studentPollMs({status}),6000)
  for (const status of ['invite','rules']) assert.equal(studentPollMs({status}),15000)
})

test('숨은 탭, 복귀 이벤트 중복, 조회 횟수 제한과 화면 종료를 처리한다',()=>{
  const timers=new Map()
  globalThis.document=Object.assign(new EventTarget(),{hidden:true})
  globalThis.window=Object.assign(new EventTarget(),{
    setInterval(fn,ms){timers.set(ms,fn);return ms},
    clearInterval(id){timers.delete(id)},
  })
  try {
    let reads=0
    const stop=watchVisibleStatus(()=>reads++,{intervalMs:60000,maxPolls:2})
    assert.equal(timers.size,0)
    document.hidden=false
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('focus'))
    assert.equal(reads,1)
    timers.get(60000)()
    timers.get(60000)()
    assert.equal(reads,3)
    assert.equal(timers.size,0)
    document.hidden=true
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('focus'))
    assert.equal(reads,3)
    document.hidden=false
    document.dispatchEvent(new Event('visibilitychange'))
    assert.equal(timers.size,1)
    stop()
    assert.equal(timers.size,0)
    const onReturn=watchVisibleStatus(()=>reads++,{intervalMs:null})
    window.dispatchEvent(new Event('focus'))
    assert.equal(timers.size,0)
    assert.equal(reads,4)
    onReturn()
    window.dispatchEvent(new Event('focus'))
    assert.equal(reads,4)
  } finally {
    delete globalThis.window
    delete globalThis.document
  }
})

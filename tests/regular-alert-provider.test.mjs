import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {operatorTexts,operatorAlimtalk} from '../.regular-build/lib/regular/alert-provider.js'
import {run} from '../scripts/regular-alerts.cjs'

const templates={registration:'reg',noGuardian:'noGuardian',error:'issue'}
const settings={apiKey:'fixture',apiSecret:'fixture',pfId:'academy',templates}
const approved=Object.entries(operatorTexts).map(([k,content])=>({content,templateId:templates[k],
  channelId:'academy',messageType:'BA',buttons:[],status:'APPROVED'}))
const input={phone:'01000009999',receiptId:randomUUID(),candidate:{
  kind:'registration',studentName:'검수',campus:'대치',studentPhone:'01000001111',guardianPhone:'01000002222',
  stageLabel:'대치온 등록',reason:'학생 조회 실패'}}
const ok=value=>new Response(JSON.stringify(value),{status:200})

test('운영 알림톡은 검수된 채널과 문구가 일치해야 하며 두 수신처의 준비 상태를 분리한다',async()=>{
  for(const change of [{content:'다른 양식'},{channelId:'other'},{status:'INSPECTING'},{buttons:[{}]}]){
    const provider=await operatorAlimtalk(settings,async(url,o)=>{
      assert.equal(o.method,'GET')
      return ok([approved[0],{...approved[1],...change},approved[2]])
    })()
    assert.deepEqual(provider.ready,{registration:false,error:true})
    assert.equal((await provider.send(input)).accepted,false)
  }
})

test('보호자 공란 보존, 오류 연락처 최소화, 운영 수신처만 발송, 대체 문자 차단',async()=>{
  const messages=[]
  const provider=await operatorAlimtalk(settings,async(url,o)=>{
    if(o.method==='GET')return ok(approved)
    const body=JSON.parse(o.body)
    assert.equal(body.messages.length,1)
    const [message]=body.messages
    messages.push(message)
    return ok({groupInfo:{count:{registeredSuccess:1,registeredFailed:0}},messageList:[
      {messageId:'TEST',statusCode:'2000',customFields:message.customFields}]})
  })()
  for(const patch of [{},{guardianPhone:''},{kind:'error'}])
    assert.equal((await provider.send({...input,candidate:{...input.candidate,...patch}})).accepted,true)
  const fields=messages.map(m=>m.kakaoOptions.variables)
  for(const m of messages){
    assert.equal(m.to,input.phone)
    assert.equal(m.type,'ATA')
    assert.equal(m.kakaoOptions.disableSms,true)
    const key=Object.keys(templates).find(k=>templates[k]===m.kakaoOptions.templateId)
    assert.deepEqual(Object.keys(m.kakaoOptions.variables).sort(),operatorTexts[key].match(/#\{[^}]+\}/g).sort())
  }
  assert.equal(fields[0]['#{보호자번호}'],'010-0000-2222')
  assert.ok(!Object.hasOwn(fields[1],'#{보호자번호}'))
  assert.ok(operatorTexts.noGuardian.endsWith('보호자 번호:'))
  assert.equal(fields[2]['#{번호끝자리}'],'1111')
  assert.equal(fields[2]['#{처리단계}'],'대치온 등록')
  assert.doesNotMatch(JSON.stringify(fields[2]),/010/)
  for(const name of ['잘못된\n입력','#{정상아님}','https://example.org'])
    assert.equal((await provider.send({...input,candidate:{...input.candidate,studentName:name}})).accepted,false)
  assert.equal(messages.length,3)
})

test('알림 검사 명령은 DB 대상과 승인 여부만 조회하고 반복 실행은 별도로 켠다',async()=>{
  const db={query:async q=>{assert.ok(q.startsWith('SELECT'));return {rows:[{ready:true}]}}}
  const deps={withClient:f=>f(db),inspect:async()=>({ready:{registration:false,error:false}})}
  const env={REGULAR27_DATABASE_NAME:'fixture',REGULAR27_SHEET_ID:'fixture'}
  assert.deepEqual(await run(['check'],env,deps),{verified:true,templates:{registration:false,error:false},verificationReady:false})
  await assert.rejects(run(['worker'],env,deps),/ALERTS_DISABLED/)
  await assert.rejects(run(['check'],env,{...deps,withClient:f=>f({query:async()=>({rows:[]})})}),/WRONG_TARGET/)
})

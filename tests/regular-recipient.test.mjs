import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {PGlite} from '@electric-sql/pglite'
import {regularAlertSettings} from '../.regular-build/lib/regular/alert-settings.js'
import {sendNextCode} from '../.regular-build/lib/regular/recipient-verification.js'
import {verificationText,operatorAlimtalk} from '../.regular-build/lib/regular/alert-provider.js'
import {randomUUID} from 'node:crypto'

test('인증용 알림톡은 정확한 승인 양식으로 인증번호만 보내고 중복 양식이면 중지한다',async()=>{
  const tmpl={channelId:'academy',templateId:'v',content:verificationText,messageType:'BA',buttons:[],status:'APPROVED'}
  let templates=[tmpl]
  let sends=0
  const cfg={apiKey:'fixture',apiSecret:'fixture',pfId:'academy',templates:{registration:'a',noGuardian:'b',error:'c'}}
  const inspect=operatorAlimtalk(cfg,async(url,o)=>{
    if(o.method==='GET')return Response.json(templates)
    const [m]=JSON.parse(o.body).messages
    assert.equal(m.kakaoOptions.disableSms,true)
    assert.equal(m.kakaoOptions.templateId,'v')
    assert.deepEqual(m.kakaoOptions.variables,{'#{인증번호}':'012345'})
    sends++
    return Response.json({groupInfo:{count:{registeredSuccess:1,registeredFailed:0}},
      messageList:[{messageId:'fixture',statusCode:'2000',customFields:m.customFields}]})
  })
  const p=await inspect()
  assert.equal((await p.sendCode('01000009001',randomUUID(),'012345')).accepted,true)
  assert.equal(sends,1)
  for(const list of [[tmpl,tmpl],[{...tmpl,status:'INSPECTING'}],[{...tmpl,channelId:'other'}],[]]){
    templates=list
    assert.equal((await inspect()).sendCode,undefined)
  }
})

test('수신 번호 인증은 저장 버전·알림 종류별 1회만 허용하며 번호 변경, 만료, 시도 횟수를 확인한다',async t=>{
  const db=new PGlite()
  t.after(()=>db.close())
  for(const m of ['001_initial','002_billing','003_lms','004_discord','005_welcome','006_recovery',
    '007_admin_edits','008_manual_lms','009_external_paid','010_products','011_operational_alerts','016_recipient_verification'])
    await db.exec(readFileSync(new URL('../db/regular/'+m+'.sql',import.meta.url),'utf8'))
  const origin='https://fixture.example.org'
  const request=async(method,body,patch={},from=origin)=>{
    const req=new Request(origin+'/api/admin/regular/alerts',{method,headers:{origin:from,'Content-Type':'application/json'},
      ...(body?{body:JSON.stringify(body)}:{})})
    return regularAlertSettings(req,{enabled:true,authed:async()=>true,run:fn=>fn(db),origin,...patch})
  }
  const read=async()=> (await request('GET')).json()
  const init=await read()
  const settings={registrationPhone:'01000009001',errorPhone:'01000009002',version:init.version}
  const saved=await (await request('PUT',settings)).json()
  const reg={kind:'registration',version:saved.version}
  const err={kind:'error',version:saved.version}
  const submit=async(payload,status)=>assert.equal((await request('POST',payload)).status,status)
  assert.equal((await request('POST',reg,{authed:async()=>false})).status,401)
  assert.equal((await request('POST',reg,{},'https://other.example')).status,403)
  await submit(reg,409)
  await db.exec('UPDATE regular27.alert_settings SET worker_seen_at=now(),verification_ready=true')
  await submit({...reg,phone:settings.errorPhone},400)
  await submit(reg,200)
  await submit(reg,429)
  let code
  const send=async(phone,id,value)=>{
    assert.equal(phone,settings.registrationPhone)
    assert.match(value,/^\d{6}$/)
    code=value
    return {accepted:true}
  }
  assert.equal(await sendNextCode(db,send),'sent')
  assert.equal(await sendNextCode(db,send),'empty')
  await submit({...err,code},400)
  assert.equal((await read()).registrationVerified,false)
  await submit({...reg,code},200)
  assert.equal((await read()).registrationVerified,true)
  assert.equal((await read()).errorVerified,false)
  await submit({...reg,code},409)
  await submit(err,200)
  await sendNextCode(db,async(phone,id,value)=>{code=value;throw Error('lost acknowledgement')})
  const wrong=code==='000000'?'111111':'000000'
  for(let i=0;i<5;i++)await submit({...err,code:wrong},400)
  await submit({...err,code},400)
  const age=()=>db.exec("UPDATE regular27.recipient_checks SET requested_at=now()-interval '2 minutes'")
  await age()
  await submit(err,200)
  await sendNextCode(db,async(phone,id,value)=>{code=value;return {accepted:true}})
  await db.exec("UPDATE regular27.recipient_checks SET expires_at=now()-interval '1 second'")
  await submit({...err,code},400)
  await age()
  await submit(err,200)
  const changed=await (await request('PUT',{...settings,version:saved.version,registrationPhone:'01000009003'})).json()
  assert.equal(changed.registrationVerified,false)
  assert.equal(await sendNextCode(db,send),'empty')
  await submit({...err,code},409)
  assert.equal((await read()).errorVerified,false)
})

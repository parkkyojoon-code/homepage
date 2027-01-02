import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {solapiAlimtalkProvider} from '../.regular-build/lib/regular/alimtalk.js'

const live='https://pkjmath.com'
const qa='https://regular27-link-check-production.up.railway.app'
const guide='https://school.notion.site/guide-0123456789abcdef0123456789abcdef'
const settings={
  origin:live,notionUrl:guide,apiKey:'fixture',apiSecret:'fake-secret',pfId:'test-profile',
  templates:{online:'test-online',offline:'test-onsite',reissue:'test-reissue'},
}
const notice={
  kind:'online',origin:live,courseName:'수리논술 오페론',studentLabel:'홍*동',
  classLabel:'온라인',notionUrl:guide,phone:'01000000001',token:'X'.repeat(43),receiptId:randomUUID(),
  text:'이전 문자 본문은 전송하지 않음',
}
const record={statusCode:'2000',messageId:'accepted-1',customFields:{pkjmathReceiptId:notice.receiptId}}
const success={groupInfo:{count:{registeredSuccess:1,registeredFailed:0}},messageList:[record]}

test('버튼에 들어갈 노션 주소가 100자를 초과하면 솔라피 호출 전 중단한다',()=>{
  const url=guide.replace('guide-', 'g'.repeat(60)+'-')
  assert.ok(url.length>100)
  assert.throws(()=>solapiAlimtalkProvider({...settings,notionUrl:url}),/CONFIGURATION_REQUIRED/)
})

test('정규반 알림톡 3종은 지정된 번호와 템플릿만 사용하고 문자 대체 발송을 막는다',async()=>{
  for (const origin of [live,qa]) for (const kind of ['online','offline','reissue']) {
    const requests=[]
    const sender=solapiAlimtalkProvider({...settings,origin,fetcher:async(url,init)=>{
      requests.push({url,init})
      return Response.json(success)
    }})
    assert.deepEqual(await sender.send({...notice,kind,origin}),{accepted:true,messageId:record.messageId})
    assert.equal(requests.length,1)
    const [{url,init}]=requests
    assert.equal(url,'https://api.solapi.com/messages/v4/send-many/detail')
    assert.equal(init.method,'POST')
    assert.equal(init.redirect,'error')
    assert.match(init.headers.Authorization,/^HMAC-SHA256 apiKey=fixture, date=\S+, salt=[a-f0-9]{32}, signature=[a-f0-9]{64}$/)
    const variables={
      '#{강의명}':notice.courseName,'#{유효시간}':'48',
      '#{연결주소}':new URL(origin).hostname+(origin===qa?'/d#':'/regular/discord#link=')+notice.token,
    }
    if (kind!=='reissue') Object.assign(variables,{
      '#{학생명}':notice.studentLabel,'#{수강반}':notice.classLabel,
      '#{안내주소}':guide.slice(8),'#{수강주소}':'parkkyojoon.daechion.com',
    })
    for(const [k,value] of Object.entries(variables))if(k.endsWith('주소}'))assert.ok(('https://'+value).length<=100)
    assert.deepEqual(JSON.parse(init.body),{
      messages:[{type:'ATA',to:notice.phone,customFields:record.customFields,
        kakaoOptions:{pfId:settings.pfId,templateId:settings.templates[kind],disableSms:true,variables}}],
      strict:true,allowDuplicates:false,showMessageList:true,
    })
  }
})

test('설정 누락·중복, 잘못된 수신인이나 웹 주소는 외부 요청 전에 차단한다',async()=>{
  let calls=0
  const fetcher=async()=>{calls++;throw Error('unexpected request')}
  for (const bad of [
    {origin:live+'.example.test'},{origin:qa+'/'},{origin:'https://other.up.railway.app'},
    {notionUrl:guide+'?redirect=private'},{notionUrl:'https://school.notion.site/'+'a'.repeat(300)+'-'+'b'.repeat(32)},
    {apiSecret:''},{apiKey:'bad,key'},{pfId:' '},{templates:{...settings.templates,offline:'test-online'}},
    {templates:{...settings.templates,reissue:undefined}},
  ]) assert.throws(()=>solapiAlimtalkProvider({...settings,fetcher,...bad}),/^Error: ALIMTALK_CONFIGURATION_REQUIRED$/)
  const sender=solapiAlimtalkProvider({...settings,fetcher})
  for (const bad of [
    {origin:qa},{origin:'https://other.test'},{phone:'0101234'},{phone:'01000000001,01000000002'},
    {token:'X'.repeat(42)+'?'},{token:'X'.repeat(44)},{receiptId:'garbage'},{kind:'sms'},
    {classLabel:'#{연결주소}'},{classLabel:'토요반\nhttps://other.test'},{classLabel:'a'.repeat(251)},
    {studentLabel:' '},{courseName:'\n유출'},{notionUrl:guide.replace('school','other')},{notionUrl:undefined},
  ]) assert.deepEqual(await sender.send({...notice,...bad}),{accepted:false})
  assert.equal(calls,0)
})

test('접수 실패·오응답·서버 오류를 성공 처리하지 않고 수신번호와 링크를 반환하지 않는다',async()=>{
  for (const respond of [
    async()=>Response.json({...success,groupInfo:{count:{registeredSuccess:1,registeredFailed:1}}}),
    async()=>Response.json({...success,failedMessageList:[notice]}),
    async()=>Response.json({...success,messageList:[]}),
    async()=>Response.json({...success,messageList:[record,record]}),
    async()=>Response.json({...success,messageList:[{...record,messageId:' '}]}),
    async()=>Response.json({...success,messageList:[{...record,statusCode:'1062'}]}),
    async()=>Response.json({...success,messageList:[{...record,customFields:{pkjmathReceiptId:randomUUID()}}]}),
    async()=>new Response('unexpected'),
    async()=>Response.json(success,{status:503}),
    async()=>{throw Error(JSON.stringify(notice))},
  ]) {
    let calls=0
    const sender=solapiAlimtalkProvider({...settings,fetcher:async()=>{calls++;return respond()}})
    assert.deepEqual(await sender.send(notice),{accepted:false})
    assert.equal(calls,1)
  }
})

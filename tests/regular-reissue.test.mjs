import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'
import { adminBoard, confirmOnsite } from '../.regular-build/lib/regular/ledger.js'
import { makeOperon } from '../.regular-build/lib/regular/operon.js'
import { issueDiscord, openDiscord, readDiscord, beginDiscord, consumeDiscordState,
  finishDiscord, confirmDiscord } from '../.regular-build/lib/regular/discord-store.js'
import { requestDiscordReissue, runNextReissue } from '../.regular-build/lib/regular/discord-reissue.js'
import { discordStudent } from '../.regular-build/lib/regular/discord-http.js'
import { requestReissueHttp } from '../.regular-build/lib/regular/recovery-http.js'
import { regularAdmin, regularDiscordAdmin } from '../.regular-build/lib/regular/admin-http.js'
import { run } from '../scripts/regular-followup.cjs'

const offer=makeOperon({
  onlineTuition:10000, offlineTuition:20000, textbookFee:1000, lectureId:'10', lessonId:'20',
  offlineLectureIds:['10'], classes:[{classId:'sat',campus:'검수관',schedule:'토요일 오전'}],
},{tenantId:'fixture',lectures:[{id:'10',name:'검수',opened:true,lessons:[{id:'20',name:'1~4주'}]}]},true)
const settings={origin:'https://regular.example.test',sheetId:'fixture-roster'}
const input={name:'가상 학생',studentPhone:'01000001111'}
const guardianPhone='01000002222'

describe('오페론 디스코드 연결 전 학생 본인 문자 재발급',()=>{
  const db=new PGlite()
  const messages=[]
  const rows=async()=> (await db.query('SELECT * FROM regular27.discord_reissues ORDER BY requested_at')).rows
  const request=(data=input)=>requestDiscordReissue(db,settings,data)
  const send=(reply=()=>({accepted:true,messageId:randomUUID()}))=>runNextReissue(db,{
    async send(job){messages.push(job); return reply(job)},
  },settings)
  const token=()=>messages.at(-1).token
  const previous=()=>db.query("UPDATE regular27.discord_reissues SET requested_at=requested_at-interval '6 minutes'")
  const pause=()=>db.query('INSERT INTO regular27.discord_pauses(registration_id) SELECT registration_id FROM regular27.discord_links')
  const replace=async()=> (await issueDiscord(db,reg.id,reg.studentKey,true)).token
  let reg,original
  const {origin,sheetId}=settings
  const notionUrl='https://example.notion.site/guide-0123456789abcdef0123456789abcdef'
  const web={enabled:true,origin,sheetId,followup:true,recovery:true,reissue:true,notionUrl,
    clientId:'100000000000000001',clientSecret:'fixture',cardUrl:'https://forms.gle/Testing12345',run:fn=>fn(db)}
  const admin={...web,discordSheet:sheetId,authed:async()=>true}
  const http=(body=input,headers={},ports=web)=>requestReissueHttp(new Request(origin+'/api/regular/discord/reissue',{
    method:'POST',headers:{origin,'Content-Type':'application/json',...headers},body:JSON.stringify(body),
  }),ports)
  const change=(paused,ports=admin,changes={})=>regularDiscordAdmin(new Request(origin+'/api/admin/regular/discord',{
    method:'PATCH',headers:{origin,'Content-Type':'application/json'},
    body:JSON.stringify({registrationId:reg.id,studentKey:reg.studentKey,paused,...changes}),
  }),ports)
  const board=async()=> (await (await regularAdmin(new Request(origin),admin)).json()).registrations[0]

  it('등록 여부를 드러내지 않고 임의 수신인·다른 사이트·잘못된 입력을 거부한다',async()=>{
    assert.equal((await http(input,{}, {...web,recovery:false})).status,404)
    assert.equal((await http(input,{}, {...web,reissue:false})).status,404)
    assert.equal((await http(input,{origin:'https://other.example.test'})).status,403)
    assert.equal((await http(input,{'Sec-Fetch-Site':'cross-site'})).status,403)
    assert.equal((await http({...input,guardianPhone})).status,400)
    assert.equal((await http({...input,name:'가상\u2028학생'})).status,400)
    assert.equal((await http({...input,name:'가'.repeat(400)})).status,413)
    for (const studentPhone of [guardianPhone,'01000003333','010-0000-1111',input.studentPhone]) {
      const res=await http({...input,studentPhone})
      assert.equal(res.status,202)
      assert.match(res.headers.get('Cache-Control'),/no-store/)
      assert.deepEqual(await res.json(),{ok:true})
    }
    assert.equal((await rows()).length,1)
    assert.deepEqual(messages,[])
  })
  it('웹 설정과 명단이 일치할 때만 한 번 발송하고 기존 문자는 새 링크를 열 때까지 유지한다',async()=>{
    const dbName=(await db.query('SELECT current_database() AS db')).rows[0].db
    const env={REGULAR27_SHEET_ID:sheetId,REGULAR27_ORIGIN:origin,REGULAR27_WELCOME_NOTION_URL:notionUrl,
      REGULAR27_DATABASE_NAME:dbName,REGULAR27_WELCOME_GUIDE_REVIEWED:'true',REGULAR27_DISCORD_REISSUE_ENABLED:'true'}
    const deps={withClient:fn=>fn(db),provider:{async send(msg){
      messages.push(msg)
      return {accepted:true,messageId:randomUUID()}
    }},fetch:(url,init)=>discordStudent(new Request(url,init),web)}
    const worker=(cmd,flags=env,io=deps)=>run(['reissue',cmd,dbName],flags,io)
    await http()
    assert.equal((await board()).recovery.status,'queued')
    await assert.rejects(worker('once',{...env,REGULAR27_DISCORD_REISSUE_ENABLED:'false'}),/FOLLOWUP_DISABLED/)
    await assert.rejects(worker('worker'),/LOOP_DISABLED/)
    await assert.rejects(worker('once',{...env,REGULAR27_SHEET_ID:'wrong'}),/WELCOME_WEB_NOT_READY/)
    await assert.rejects(worker('once',env,{...deps,fetch:async()=>new Response(null,{
      status:204,headers:{'X-Regular-Welcome':'ready-v1'},
    })}),/WELCOME_WEB_NOT_READY/)
    assert.deepEqual(await worker('check'),{reissue:'config_checked'})
    assert.deepEqual(await worker('preflight'),{reissue:'web_checked'})
    assert.deepEqual(messages,[])
    assert.deepEqual(await worker('once'),{reissue:'accepted'})
    assert.deepEqual(await worker('once'),{reissue:'empty'})
    assert.equal(messages.length,1)
    assert.equal(messages[0].phone,input.studentPhone)
    const updated=await board()
    assert.equal(updated.recovery.status,'accepted')
    assert.ok(!JSON.stringify(updated).includes('#link='))
    const {session}=await openDiscord(db,original)
    await openDiscord(db,token())
    await assert.rejects(readDiscord(db,session))
  })
  it('관리자 중지로 세션·예약·기존 문자만 차단하고 수납과 학생카드는 유지한다',async()=>{
    const {session}=await openDiscord(db,original)
    await http()
    const prev=await board()
    assert.equal((await change(true,{...admin,authed:async()=>false})).status,401)
    assert.equal((await change(true,admin,{studentKey:'R27-999'})).status,409)
    assert.equal((await change('true')).status,400)
    assert.equal((await change(true)).status,200)
    assert.equal((await change(true)).status,200)
    const held=await board()
    assert.equal(held.recovery.paused,true)
    assert.equal(held.recovery.status,'cancelled')
    assert.equal(held.discord,undefined)
    assert.ok(held.card)
    assert.deepEqual(held.card,prev.card)
    assert.equal(held.paid,prev.paid)
    await assert.rejects(readDiscord(db,session))
    await assert.rejects(issueDiscord(db,reg.id,reg.studentKey,true))
    assert.equal((await http()).status,202)
    assert.equal(await send(),'empty')
    assert.equal((await change(false)).status,200)
    assert.equal((await board()).discord.status,'expired')
    await assert.rejects(openDiscord(db,original))
    assert.deepEqual(messages,[])
  })
  before(async()=>{
    for (const file of ['001_initial','002_billing','003_lms','004_discord','005_welcome','006_recovery','007_admin_edits','008_manual_lms','009_external_paid'])
      await db.exec(readFileSync(new URL('../db/regular/'+file+'.sql',import.meta.url),'utf8'))
  })
  after(()=>db.close())
  beforeEach(async()=>{
    messages.length=0
    await db.exec('TRUNCATE regular27.students CASCADE')
    await db.query('UPDATE regular27.intake SET offer=$1,roster_imported_at=now(),roster_file=$2,next_number=8',
      [JSON.stringify(offer),settings.sheetId])
    const {classes}=await adminBoard(db)
    reg=(await confirmOnsite(db,randomUUID(),{
      student:{...input,guardianPhone},classId:classes[0].classId,
      evidence:{kind:'roster',reference:'검수 명단'},checkedBy:'담당자',
    })).registration
    original=(await issueDiscord(db,reg.id,reg.studentKey,false)).token
  })

  it('이름과 학생 본인 번호가 모두 맞아야 예약하며 학생·보호자 정보와 링크 원문은 저장하지 않는다',async()=>{
    await request({...input,name:'다른 학생'})
    await request({...input,studentPhone:guardianPhone})
    await request({...input,studentPhone:'01000003333'})
    assert.equal(await send(),'empty')
    assert.equal((await rows()).length,0)
    assert.equal(await request({name:'  가상   학생 ',studentPhone:'010-0000-1111'}),undefined)
    await request()
    assert.equal(messages.length,0)
    assert.equal(await send(),'accepted')
    assert.equal(await send(),'empty')
    assert.equal(messages.length,1)
    assert.equal(messages[0].phone,input.studentPhone)
    assert.equal(messages[0].kind,'reissue')
    assert.equal(messages[0].origin,settings.origin)
    assert.match(token(),/^[A-Za-z0-9_-]{43}$/)
    const data=await rows()
    assert.equal(data.length,1)
    assert.equal(data[0].token_hash.length,43)
    for(const value of [input.name,input.studentPhone,guardianPhone,original,token()])
      assert.equal(JSON.stringify(data).includes(value),false)
  })

  it('새 문자를 수신해 열기 전에는 기존 세션과 링크를 보존하고, 열린 뒤에만 교체한다',async()=>{
    const {session}=await openDiscord(db,original)
    await request()
    assert.equal(await send(),'accepted')
    assert.equal((await readDiscord(db,session)).status,'login')
    await openDiscord(db,original)
    const replacement=token()
    assert.equal((await openDiscord(db,replacement)).view.status,'login')
    await assert.rejects(readDiscord(db,session),{code:'invalid'})
    await assert.rejects(openDiscord(db,original),{code:'invalid'})
    assert.equal((await openDiscord(db,replacement)).view.status,'login')
    assert.equal((await rows())[0].token_hash,null)
  })

  it('기존 링크가 만료됐어도 새 링크로 진행하며, 교체 후보는 최근에 정상 접수된 한 건만 유효하다',async()=>{
    await db.query("UPDATE regular27.discord_links SET expires_at=now()-interval '1 minute'")
    await request()
    await send()
    const earlier=token()
    await previous()
    await request()
    await send()
    assert.equal(messages.length,2)
    await assert.rejects(openDiscord(db,earlier),{code:'invalid'})
    await openDiscord(db,token())
  })

  it('연결이 이미 확정된 경우 새 계정이나 추가 수강 권한을 만들지 않는다',async()=>{
    await request()
    await send()
    const {session}=await openDiscord(db,original)
    const attempt=await consumeDiscordState(db,session,await beginDiscord(db,session))
    const account={id:'123456789012345678',username:'example'}
    await finishDiscord(db,session,attempt,account)
    await confirmDiscord(db,session,account.id,(await readDiscord(db,session)).confirmation)
    await assert.rejects(openDiscord(db,token()),{code:'invalid'})
    await previous()
    await request()
    assert.equal(await send(),'empty')
    assert.equal(messages.length,1)
    assert.equal((await readDiscord(db,session)).account.id,account.id)
  })

  it('한국 시각 자정에 하루 3회 제한만 초기화하고 5분 간격은 유지한다',async()=>{
    // Fixed DB request clock to make the midnight boundary deterministic in CI.
    async function at(instant){
      const clock={query:(sql,params)=>db.query(sql.replaceAll('now()', "timestamptz '"+instant+"'"),params)}
      await requestDiscordReissue(clock,settings,input)
    }
    for (const time of ['14:40','14:45','14:58','14:59','15:00'])
      await at('2027-01-01 '+time+':00+00')
    assert.equal((await rows()).length,3)
    await at('2027-01-01 15:03:00+00')
    await at('2027-01-01 15:09:00+00')
    await at('2027-01-01 15:15:00+00')
    await at('2027-01-01 15:25:00+00')
    assert.equal((await rows()).length,6)
  })

  it('첫 안내 발송 중에는 예약하지 않고 재발급 발송이 겹쳐도 한 번만 호출한다',async()=>{
    await db.query(`INSERT INTO regular27.welcome_messages(registration_id,receipt_id,state)
      VALUES ($1,$2,'sending')`,[reg.id,randomUUID()])
    await request()
    assert.equal((await rows()).length,0)
    await db.query("UPDATE regular27.welcome_messages SET reserved_at=now()-interval '3 minutes'")
    await request()
    let nested
    const result=await send(async()=>{
      await request()
      nested=await send()
      return {accepted:true,messageId:'first'}
    })
    assert.equal(result,'accepted')
    assert.equal(nested,'empty')
    assert.equal(messages.length,1)
  })

  it('응답 유실 또는 발송 중단은 확인 대상으로 남기며 자동 재시도하지 않는다',async()=>{
    await request()
    assert.equal(await send(job=>{throw Error(job.phone+job.token)}),'review')
    assert.equal(await send(),'empty')
    assert.equal((await rows())[0].token_hash,null)
    await assert.rejects(openDiscord(db,token()),{code:'invalid'})
    await openDiscord(db,original)
    await previous()
    await request()
    await db.query("UPDATE regular27.discord_reissues SET state='sending',reserved_at=now()-interval '3 minutes' WHERE state='queued'")
    assert.equal(await send(),'empty')
    assert.equal(messages.length,1)
    assert.deepEqual((await rows()).map(r=>r.state),['review','review'])
  })

  it('문자 업체가 중복 발송 번호나 빈 응답을 보내도 직전 정상 링크는 유효하다',async()=>{
    const repeated=()=>({accepted:true,messageId:'repeated'})
    await request()
    assert.equal(await send(repeated),'accepted')
    const valid=token()
    for(const reply of [repeated,()=>({accepted:true})]){
      await previous()
      await request()
      assert.equal(await send(reply),'review')
      await assert.rejects(openDiscord(db,token()),{code:'invalid'})
    }
    await openDiscord(db,valid)
  })

  it('발송 대기 중 전화번호 변경·관리자 재발급·오래된 요청은 모두 발송하지 않는다',async()=>{
    await request()
    await previous()
    assert.equal(await send(),'cancelled')
    await request()
    await replace()
    assert.equal(await send(),'cancelled')
    await previous()
    await request()
    await db.query("UPDATE regular27.students SET student_phone='01000009999'")
    assert.equal(await send(),'cancelled')
    assert.equal(messages.length,0)
  })

  it('중지 전에 접수된 요청은 취소하며 중지 후에는 요청을 받지 않는다',async()=>{
    await request()
    await pause()
    assert.equal(await send(),'cancelled')
    await previous()
    await request()
    assert.equal(await send(),'empty')
    assert.equal(messages.length,0)
  })

  it('관리자가 발송 중에 교체한 링크를 새 후보가 덮어쓰지 않는다',async()=>{
    await request()
    let manual
    assert.equal(await send(async()=>{
      manual=await replace()
      return {accepted:true,messageId:'delayed'}
    }),'review')
    await assert.rejects(openDiscord(db,token()),{code:'invalid'})
    await openDiscord(db,manual)
  })

  it('중지 전에 전달된 후보나 확인 대상 주소로는 새 세션을 만들지 않는다',async()=>{
    await request()
    await send()
    await db.query("UPDATE regular27.students SET student_phone='01000009999'")
    await assert.rejects(openDiscord(db,token()),{code:'invalid'})
    await db.query("UPDATE regular27.students SET student_phone=$1",[input.studentPhone])
    await pause()
    await assert.rejects(openDiscord(db,token()),{code:'invalid'})
  })

  it('다른 명단, 잘못된 발송 주소는 예약 또는 발송을 시작하지 않는다',async()=>{
    await assert.rejects(requestDiscordReissue(db,{sheetId:'other'},input))
    assert.equal((await rows()).length,0)
    await request()
    await assert.rejects(runNextReissue(db,null,{...settings,origin:'http://insecure.example.test'}))
    await assert.rejects(runNextReissue(db,null,{...settings,sheetId:'other'}))
    assert.equal((await rows())[0].state,'queued')
  })
})

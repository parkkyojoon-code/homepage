import {after,before,beforeEach,describe,it} from 'node:test'
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {PGlite} from '@electric-sql/pglite'
import {adminBoard,confirmOnsite} from '../.regular-build/lib/regular/ledger.js'
import {makeOperon} from '../.regular-build/lib/regular/operon.js'
import {discordStudent,discordCallback,discordWebPorts} from '../.regular-build/lib/regular/discord-http.js'
import {issueDiscord,openDiscord,beginDiscord,consumeDiscordState,finishDiscord,readDiscord,
  confirmDiscord} from '../.regular-build/lib/regular/discord-store.js'
import {runNextDiscord} from '../.regular-build/lib/regular/discord-worker.js'
import {setRecoveryPaused} from '../.regular-build/lib/regular/recovery-admin.js'
import {guideVersion,rosterVersion} from '../.regular-build/lib/regular/welcome-readiness.js'

const origin='https://regular.example.test'
const route=origin+'/api/regular/discord'
const issuer='https://discord.com'
const id=i=>'12345678901234567'+i
const student={id:id(11),username:'test_student'}
const offer=makeOperon({
  onlineTuition:10000,offlineTuition:20000,textbookFee:1000,lectureId:'10',lessonId:'20',
  offlineLectureIds:['10'],classes:[{classId:'sat',campus:'검수관',schedule:'토요일 오전'}],
},{tenantId:'fixture',lectures:[{id:'10',name:'검수',opened:true,lessons:[{id:'20',name:'첫 차시'}]}]},true)
const config={guildId:id(1),botId:id(2),entryChannelId:id(3),categoryId:id(4),coachRoleId:id(5),
  ascenderRoleId:id(6),protectedUserIds:[id(7)],classes:{sat:{roleId:id(9),label:'검수관 · 토요일 오전'}}}
const scope={from:'2000-01-01T00:00:00Z'}
const digest=s=>createHash('sha256').update(s).digest('base64url')
const privateText=/01000001111|가상 학생|fixture-secret|fixture-token|fixture-code|R27-008/

describe('등록한 디스코드 계정으로 이어하기',()=>{
  const db=new PGlite()
  let ports,reg,account,calls,token,first
  before(async()=>{
    for (const file of ['001_initial','002_billing','003_lms','004_discord','005_welcome','006_recovery','007_admin_edits','008_manual_lms','009_external_paid'])
      await db.exec(readFileSync(new URL('../db/regular/'+file+'.sql',import.meta.url),'utf8'))
  })
  after(()=>db.close())
  beforeEach(async()=>{
    await db.exec('TRUNCATE regular27.students,regular27.discord_resume_attempts CASCADE')
    await db.query('UPDATE regular27.intake SET offer=$1,roster_imported_at=now(),roster_file=$2,next_number=8',
      [JSON.stringify(offer),'fixture-roster'])
    const {classes}=await adminBoard(db)
    reg=(await confirmOnsite(db,randomUUID(),{student:{name:'가상 학생',studentPhone:'01000001111'},
      classId:classes[0].classId,evidence:{kind:'roster',reference:'검수 명단'},checkedBy:'실장'})).registration
    token=(await issueDiscord(db,reg.id,reg.studentKey,false)).token
    first=(await openDiscord(db,token)).session
    const state=await beginDiscord(db,first)
    await finishDiscord(db,first,await consumeDiscordState(db,first,state),student)
    await confirmDiscord(db,first,student.id,(await readDiscord(db,first)).confirmation)
    calls=[]
    account={...student,username:'changed_name'}
    ports={...discordWebPorts({REGULAR27_DISCORD_ENABLED:'true',REGULAR27_DISCORD_RECOVERY_ENABLED:'true',
      REGULAR27_DISCORD_REISSUE_ENABLED:'true',REGULAR27_ORIGIN:origin,REGULAR27_SHEET_ID:'fixture-roster',
      REGULAR27_DISCORD_CLIENT_ID:id(2),REGULAR27_DISCORD_CLIENT_SECRET:'fixture-secret'}),
      run:fn=>fn(db),fetch:async(url,options)=>{
        calls.push({url,options})
        if (url===issuer+'/api/oauth2/token')
          return Response.json({access_token:'fixture-token',token_type:'Bearer',scope:'identify'})
        if (url===issuer+'/api/v10/users/@me') return Response.json(account)
        if (url===issuer+'/api/oauth2/token/revoke') return new Response(null,{status:204})
        throw Error('unexpected provider')
      }}
  })
  const request=(data,cookie='',headers={})=>discordStudent(new Request(route,{method:'POST',
    headers:{Origin:origin,'Content-Type':'application/json',Cookie:cookie,...headers},
    body:JSON.stringify(data)}),ports)
  const link=async()=>(await db.query('SELECT * FROM regular27.discord_links')).rows[0]
  const pause=value=>setRecoveryPaused(db,reg.id,reg.studentKey,value)
  async function start() {
    const res=await request({action:'resume'})
    assert.equal(res.status,200)
    const {url}=await res.json()
    const p=new URL(url)
    assert.equal(p.origin+p.pathname,issuer+'/oauth2/authorize')
    assert.equal(p.searchParams.get('scope'),'identify')
    assert.equal(p.searchParams.get('redirect_uri'),route+'/callback')
    assert.doesNotMatch(url,privateText)
    const cookies=res.headers.getSetCookie()
    assert.equal(cookies.length,2)
    for (const c of cookies) assert.match(c,/^__Host-[^=]+=[\w-]{43}; Path=\/; Max-Age=(600|86400); HttpOnly; Secure; SameSite=Lax$/)
    const cookie=cookies.map(c=>c.split(';')[0]).join('; ')
    const session=cookies.find(c=>c.includes('Max-Age=86400')).split(';')[0]
    const verifier=cookies.find(c=>c.includes('Max-Age=600')).split(';')[0].split('=')[1]
    assert.equal(p.searchParams.get('code_challenge'),digest(verifier))
    return {cookie,session,verifier,state:p.searchParams.get('state')}
  }
  async function callback(flow,expected='',extra={code:'fixture-code'}) {
    const query=new URLSearchParams({iss:issuer,state:flow.state,...extra})
    const res=await discordCallback(new Request(route+'/callback?'+query,{headers:{Cookie:flow.cookie}}),ports)
    assert.equal(res.status,303)
    assert.equal(res.headers.get('location'),'/regular/discord'+(expected?'?auth='+expected:''))
    assert.equal(res.headers.get('referrer-policy'),'no-referrer')
    assert.match(res.headers.get('cache-control'),/no-store/)
    assert.equal(await res.text(),'')
    // A late callback never sends a replacement authorization cookie.
    assert.ok(res.headers.getSetCookie().every(c=>c.includes('Max-Age=0')))
  }
  async function status(flow,expected=200){
    const res=await request({action:'status'},flow.session)
    assert.equal(res.status,expected)
    const data=await res.json()
    assert.doesNotMatch(JSON.stringify(data),privateText)
    if (expected!==200) assert.deepEqual(Object.keys(data),['error'])
    return data
  }

  it('기존 세션과 문자 링크가 만료돼도 같은 고유 ID로만 이어간다',async()=>{
    await db.exec("UPDATE regular27.discord_sessions SET expires_at=now()-interval '1 day'; UPDATE regular27.discord_links SET expires_at=now()-interval '1 day'")
    const previous=await link(),flow=await start()
    await status(flow,401)
    const stored=JSON.stringify((await db.query('SELECT * FROM regular27.discord_resume_attempts')).rows)
    for (const raw of [flow.session.split('=')[1],flow.verifier,flow.state.slice(2)]) assert.ok(!stored.includes(raw))
    await callback(flow)
    assert.equal(calls[0].options.body.get('code_verifier'),flow.verifier)
    assert.equal(calls[2].options.body.get('token'),'fixture-token')
    assert.deepEqual(await status(flow),{account,classLabel:reg.classLabel,lms:'pending',status:'checking'})
    assert.deepEqual(await link(),previous)
    await callback(flow,'resume-failed')
    assert.equal(calls.length,3)
    assert.equal((await request({action:'open',token})).status,401)
    assert.equal((await request({action:'login'},flow.session)).status,409)
    await issueDiscord(db,reg.id,reg.studentKey,true)
    await status(flow,401)
  })

  it('다른 계정이나 미연결 계정은 이전 브라우저의 반과 입장 정보를 받지 않는다',async()=>{
    const previous=await link()
    account={...student,id:id(22)}
    const flow=await start()
    await callback(flow,'unlinked')
    await status(flow,401)
    assert.deepEqual(await link(),previous)
    await db.exec("UPDATE regular27.discord_links SET discord_id=NULL,bound_at=NULL,state='issued',next_try=NULL")
    account=student
    const unbound=await start()
    await callback(unbound,'unlinked')
    await status(unbound,401)
    assert.equal((await link()).discord_id,null)
  })

  it('명의 입력, 교차 출처, 다른 탭, 만료, 취소, 잘못된 발급자를 차단한다',async()=>{
    assert.equal((await request({action:'resume',userId:student.id})).status,400)
    assert.equal((await request({action:'resume'},'',{Origin:'https://outside.test'})).status,403)
    assert.equal(discordWebPorts({}).recovery,false)
    ports.recovery=false
    assert.equal((await request({action:'resume'})).status,404)
    ports.recovery=true
    const firstTab=await start(),second=await start()
    await callback({...firstTab,cookie:firstTab.cookie.replace(firstTab.session,second.session)},'resume-failed')
    await callback({...firstTab,cookie:firstTab.cookie.replace(firstTab.verifier,second.verifier)},'resume-failed')
    await callback(second,'resume-cancelled',{error:'access_denied'})
    await callback(second,'resume-failed')
    await callback(firstTab,'resume-failed',{code:'fixture-code',iss:'https://outside.test'})
    const stale=await start()
    await db.exec("UPDATE regular27.discord_resume_attempts SET expires_at=now()-interval '1 second'")
    await callback(stale,'resume-failed')
    assert.equal(calls.length,0)
    await start()
    assert.equal((await db.query('SELECT * FROM regular27.discord_resume_attempts')).rows.length,1)
  })

  it('로그인 중 수강이 중단되면 이전 세션과 새 연결을 모두 차단한다',async()=>{
    const flow=await start(),previous=await link()
    const fetch=ports.fetch
    ports.fetch=async(url,options)=>{
      if(url.endsWith('/users/@me')) await db.query('INSERT INTO regular27.discord_pauses(registration_id) VALUES($1)',[reg.id])
      return fetch(url,options)
    }
    await callback(flow,'unlinked')
    await status(flow,401)
    await assert.rejects(readDiscord(db,first),{code:'invalid'})
    assert.deepEqual(await link(),previous)
  })

  it('만료된 입장 초대는 입장 확인을 눌렀을 때만 갱신하고 검토 중인 작업은 건드리지 않는다',async()=>{
    await db.exec("UPDATE regular27.discord_links SET state='invite',invite_requested=false,next_try=NULL,invite_code='expired',invite_until=now()-interval '1 hour'")
    const flow=await start()
    await callback(flow)
    assert.equal((await status(flow)).inviteUrl,undefined)
    assert.equal((await link()).invite_requested,false)
    assert.equal((await request({action:'check'},flow.session)).status,200)
    assert.equal((await link()).invite_requested,true)
    await db.exec("UPDATE regular27.discord_links SET state='review',issue='room',next_try=NULL,invite_code=NULL,invite_until=NULL")
    const review=await start(),before=await link()
    await callback(review)
    assert.equal((await status(review)).status,'review')
    assert.deepEqual(await link(),before)
  })

  it('수동 중지 중에는 기한이 지나도 처리하지 않고 재허용 시 남은 재시도 간격을 지킨다',async()=>{
    const bot={async planRoom(_target,ids){return ids[0]},member:async()=>'rules'}
    const run=()=>runNextDiscord(db,config,()=>bot,scope)
    await db.exec("UPDATE regular27.discord_links SET failures=1,issue='network',next_try=now()+interval '1 hour'")
    const deadline=(await link()).next_try
    await pause(true)
    await pause(false)
    assert.deepEqual((await link()).next_try,deadline)
    assert.equal(await run(),'empty')
    await pause(true)
    await db.exec("UPDATE regular27.discord_links SET next_try=now()-interval '1 minute'")
    assert.equal(await run(),'empty')
    await pause(false)
    assert.equal(await run(),'rules')
    assert.equal((await link()).failures,0)
    await assert.rejects(readDiscord(db,first),{code:'invalid'})
  })

  for (const state of ['checking','invite','rules','creating']) {
    it('중지 때 예약이 사라진 미결 건만 재허용 후 한 번 다시 확인한다 · '+state,async()=>{
      await db.query(`UPDATE regular27.discord_links SET state=$1,failures=2,issue='network',next_try=NULL`,[state])
      const bot={async planRoom(_target,ids){return ids[0]},member:async()=>'assigned',
        findRoom:async()=>id(12),verifyRoom:async()=>true}
      const run=()=>runNextDiscord(db,config,()=>bot,scope)
      await pause(false)
      assert.equal(await run(),'empty')
      await pause(true)
      await pause(false)
      assert.equal((await link()).failures,2)
      assert.equal(await run(),'ready')
      await pause(false)
      assert.equal(await run(),'empty')
      assert.equal((await link()).room_id,id(12))
    })
  }

  for (const missing of ['role','room']) {
    it('생성 중 응답이 끊긴 건은 재허용해도 기존 권한이나 방을 다시 만들지 않는다 · '+missing,async()=>{
      await db.query(`UPDATE regular27.discord_links SET state='creating',role_started=true,room_started=$1,
        guild_id=$2,role_id=$3,category_id=$4`,[missing==='room',config.guildId,config.classes.sat.roleId,config.categoryId])
      const writes=[]
      const bot={async planRoom(_target,ids){return ids[0]},member:async()=>missing==='role'?'member':'assigned',
        invite:async()=>writes.push('invite'),addRole:async()=>writes.push('role'),
        findRoom:async()=>null,createRoom:async()=>writes.push('room')}
      await pause(true)
      await pause(false)
      assert.equal(await runNextDiscord(db,config,()=>bot,scope),'review')
      assert.equal((await link()).issue,missing)
      await pause(true)
      await pause(false)
      assert.equal(await runNextDiscord(db,config,()=>bot,scope),'empty')
      assert.deepEqual(writes,[])
    })
  }

  it('취소된 초대는 다시 허용해도 학생의 입장 확인 전까지 재발급하지 않는다',async()=>{
    await db.exec("UPDATE regular27.discord_links SET state='invite',invite_requested=true")
    await pause(true)
    await pause(false)
    const row=await link()
    assert.equal(row.invite_requested,false)
    assert.equal(row.next_try,null)
    const flow=await start()
    await callback(flow)
    assert.equal((await request({action:'check'},flow.session)).status,200)
    assert.equal((await link()).invite_requested,true)
  })

  for (const condition of ['정상','서버 탈퇴','역할 회수','방 삭제']) {
    it('완료된 방은 조회만 하고 권한이나 방을 다시 만들지 않는다 · '+condition,async()=>{
      await db.query(`UPDATE regular27.discord_links SET state='ready',next_try=NULL,ready_at=now(),
        guild_id=$1,role_id=$2,room_id=$3,category_id=$4`,[config.guildId,config.classes.sat.roleId,id(12),config.categoryId])
      const flow=await start()
      await callback(flow)
      assert.equal((await status(flow)).status,'checking')
      const writes=[]
      const bot={
        async planRoom(_target,ids){return ids[0]},
        member:async()=>condition==='서버 탈퇴'?'absent':condition==='역할 회수'?'member':'assigned',
        verifyRoom:async()=>condition!=='방 삭제',
        invite:async()=>writes.push('invite'),addRole:async()=>writes.push('role'),
        findRoom:async()=>writes.push('lookup'),createRoom:async()=>writes.push('room'),
      }
      const target=condition==='정상'?'ready':'review'
      assert.equal(await runNextDiscord(db,config,()=>bot,scope),target)
      assert.deepEqual(writes,[])
      const result=await status(flow)
      assert.equal(result.status,target)
      assert.equal(result.roomUrl,target==='ready'?issuer+'/channels/'+id(1)+'/'+id(12):undefined)
    })
  }

  it('재발급용 준비 점검은 두 기능이 켜졌을 때만 전용 응답을 준다',async()=>{
    Object.assign(ports,{followup:true,notionUrl:'https://example.notion.site/0123456789abcdef0123456789abcdef',
      cardUrl:'https://forms.gle/Testing12345'})
    const check={action:'readiness',guide:guideVersion(ports),roster:await rosterVersion(db,ports.sheetId)}
    const probe=()=>request(check,'',{'X-Regular-Reissue':'1'})
    assert.equal((await request(check)).headers.get('X-Regular-Reissue'),null)
    assert.equal((await probe()).headers.get('X-Regular-Reissue'),'ready-v1')
    ports.reissue=false
    assert.equal((await probe()).status,404)
    Object.assign(ports,{reissue:true,recovery:false})
    assert.equal((await probe()).status,404)
    assert.equal((await request(check)).status,204)
  })
})

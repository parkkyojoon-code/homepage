import {after,before,beforeEach,describe,it} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {PGlite} from '@electric-sql/pglite'
import {adminBoard,confirmOnsite,previewWeb,registerWeb} from '../.regular-build/lib/regular/ledger.js'
import {regularAdmin,regularDiscordAdmin} from '../.regular-build/lib/regular/admin-http.js'
import {makeOperon} from '../.regular-build/lib/regular/operon.js'
import {sendNextBill,pollNextPayment} from '../.regular-build/lib/regular/billing.js'
import {DiscordProviderError} from '../.regular-build/lib/regular/discord-contract.js'
import {issueDiscord,openDiscord,readDiscord,beginDiscord,consumeDiscordState,finishDiscord,
  confirmDiscord,checkDiscord} from '../.regular-build/lib/regular/discord-store.js'
import {discordSettings,roomCategories,runNextDiscord} from '../.regular-build/lib/regular/discord-worker.js'
import cli from '../scripts/regular-discord.cjs'

const offer=makeOperon({
  onlineTuition:10000,offlineTuition:20000,textbookFee:1000,lectureId:'10',lessonId:'20',
  offlineLectureIds:['10'],classes:[{classId:'sat',campus:'검수관',schedule:'토요일 오전'}],
},{tenantId:'fixture',lectures:[{id:'10',name:'검수',opened:true,lessons:[{id:'20',name:'1~4주'}]}]},true)
const id=n=>'12345678901234567'+n
const config={guildId:id(1),botId:id(2),entryChannelId:id(3),categoryId:id(4),coachRoleId:id(5),
  ascenderRoleId:id(6),protectedUserIds:[id(7)],classes:{
    online:{roleId:id(8),label:'온라인'},sat:{roleId:id(9),label:'검수관 · 토요일 오전',categoryId:id(10)}}}
const student={name:'가상 학생',studentPhone:'01000001111'}
const origin='https://regular.example.test'
const user={id:id(11),username:'fixture'}
const scope={from:'2026-01-01T00:00:00Z'}
const sheet='fixture-roster'
function fakeBot() {
  return {
    status:'absent',invites:0,roles:0,rooms:0,existing:null,grant:null,
    async planRoom(_target,ids){return ids[0]},
    async member(){return this.status},
    async invite(who){
      this.invites++
      assert.equal(who,user.id)
      return {code:'example',createdAt:new Date().toISOString(),expiresAt:new Date(Date.now()+890000).toISOString()}
    },
    async addRole(who,role){
      this.roles++
      this.status='assigned'
      this.grant={who,role}
    },
    async findRoom(){return this.existing},
    async createRoom(room){
      this.rooms++
      this.target=room
      this.existing=id(12)
      return this.existing
    },
    async verifyRoom(room,roomId){return roomId===this.existing && room.userId===user.id},
  }
}

it('디스코드 단독 검사는 DB와 명단 없이 서버만 조회하고 식별자를 출력하지 않는다',async()=>{
  const cfg={...config,fallbackCategoryIds:[id(31)]}
  const env={REGULAR27_DISCORD_CONFIG:JSON.stringify(cfg),REGULAR27_DISCORD_BOT_TOKEN:'fixture'}
  let reads=0
  const deps={
    withClient:()=>assert.fail('점검 중 DB 접근'),
    makeProvider:()=>({
      async inspectServer(ids){
        reads++
        assert.deepEqual(ids,[id(4),id(31),id(10)])
        return {serverRemaining:95,categories:ids.map(categoryId=>({categoryId,remaining:50}))}
      },
    }),
  }
  assert.deepEqual(await cli.run(['inspect'],env,deps),{
    scope:'discord-only',checkedRoles:2,serverRemaining:95,remaining:95,hasSpace:true,
  })
  for (const args of [['inspect','db'],['check'],['preflight'],['worker'],['one']])
    await assert.rejects(cli.run(args,env,deps),/INVALID_COMMAND/)
  await assert.rejects(cli.run(['inspect'],{...env,REGULAR27_DISCORD_BOT_TOKEN:''},deps),/INVALID_BOT_CONFIG/)
  assert.equal(reads,1)
})

describe('정규반 디스코드 입장과 개인관리방',()=>{
  const db=new PGlite()
  const admin={enabled:true,origin,discordSheet:sheet,authed:async()=>true,run:fn=>fn(db)}
  const run=(target=scope,cfg=config)=>runNextDiscord(db,cfg,()=>bot,target)
  const due=()=>db.query("UPDATE regular27.discord_links SET next_try=now() WHERE next_try IS NOT NULL")
  const board=async()=> (await regularAdmin(new Request(origin),admin)).json()
  const getLink=async(reg,reissue=false,ports=admin)=>regularDiscordAdmin(new Request(origin,{
    method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
    body:JSON.stringify({registrationId:reg.id,studentKey:reg.studentKey,reissue}),
  }),ports)
  let bot
  before(async()=>{
    for(const file of ['001_initial.sql','002_billing.sql','003_lms.sql','004_discord.sql','005_welcome.sql','006_recovery.sql'])
      await db.exec(readFileSync(new URL('../db/regular/'+file,import.meta.url),'utf8'))
  })
  after(()=>db.close())
  beforeEach(async()=>{
    await db.exec('TRUNCATE regular27.students CASCADE')
    await db.query('UPDATE regular27.intake SET offer=$1,roster_imported_at=now(),roster_file=$2,next_number=8',
      [JSON.stringify(offer),sheet])
    bot=fakeBot()
  })
  async function onsite(info=student){
    const {classes}=await adminBoard(db)
    return (await confirmOnsite(db,randomUUID(),{student:info,classId:classes[0].classId,
      evidence:{kind:'roster',reference:'검수 명단'},checkedBy:'실장'})).registration
  }
  async function login(token,account=user){
    const {session}=await openDiscord(db,token)
    const state=await beginDiscord(db,session)
    const attempt=await consumeDiscordState(db,session,state)
    await finishDiscord(db,session,attempt,account)
    const {confirmation}=await readDiscord(db,session)
    return {session,confirmation}
  }
  async function connect(reg,account=user,reissue=false){
    const {token}=await issueDiscord(db,reg.id,reg.studentKey,reissue)
    const {session,confirmation}=await login(token,account)
    await confirmDiscord(db,session,account.id,confirmation)
    return session
  }

  function campusConfig(){
    const cfg=structuredClone(config)
    delete cfg.classes.sat
    cfg.classes.online.categoryId=cfg.categoryId
    cfg.classes.main={match:'campus',label:'검수관',roleId:id(9),categoryId:id(10)}
    return cfg
  }

  it('디스코드 작업자는 연결 토큰이나 초대 코드 조회 권한 없이 발급·대기·입장 처리를 마친다',async()=>{
    await connect(await onsite())
    const claims=[]
    const limited={async query(sql,values){
      const result=await db.query(sql,values)
      if (result.rows[0]?.student_key) claims.push(Object.keys(result.rows[0]).sort())
      return result
    }}
    await db.exec('BEGIN')
    try {
      await db.exec(`
        CREATE ROLE qa_discord_worker NOLOGIN;
        GRANT USAGE ON SCHEMA regular27 TO qa_discord_worker;
        GRANT SELECT (registration_id,student_key,class_id,class_label)
          ON regular27.discord_eligible TO qa_discord_worker;
        GRANT SELECT (id,section) ON regular27.registrations TO qa_discord_worker;
        GRANT SELECT (registration_id,discord_id,bound_at,state,guild_id,role_id,category_id,
          invite_until,invite_requested,role_started,room_started,room_id,next_try,failures,lease,lease_until),
          UPDATE (state,issue,guild_id,role_id,category_id,invite_code,invite_until,invite_requested,
          role_started,room_started,room_id,ready_at,next_try,failures,lease,lease_until)
          ON regular27.discord_links TO qa_discord_worker;
        SET LOCAL ROLE qa_discord_worker`)
      const step=()=>runNextDiscord(limited,config,()=>bot,scope)
      assert.equal(await step(),'invite')
      await due()
      assert.equal(await step(),'invite')
      assert.equal(bot.invites,1)
      await due()
      bot.status='member'
      assert.equal(await step(),'ready')
      assert.deepEqual([bot.roles,bot.rooms],[1,1])
      const allowed=['registration_id','discord_id','state','guild_id','role_id','category_id','invite_requested',
        'role_started','room_started','room_id','failures','student_key','class_id','class_label','section',
        'active_invite','recent'].sort()
      assert.deepEqual(claims,[allowed,allowed,allowed])
    } finally {
      await db.exec('ROLLBACK')
    }
  })

  it('현장 등록 당시의 캠퍼스로 역할과 방을 결정하고 이후 판매 반 변경은 따라가지 않는다',async()=>{
    const cfg=campusConfig()
    const reg=await onsite()
    await connect(reg)
    const next=structuredClone(offer)
    next.sections.find(s=>s.classId==='sat').campus='다른 검수관'
    await db.query('UPDATE regular27.intake SET offer=$1',[JSON.stringify(next)])
    bot.status='member'
    assert.equal(await run(scope,cfg),'ready')
    assert.deepEqual(bot.grant,{who:user.id,role:id(9)})
    assert.equal((await db.query('SELECT category_id FROM regular27.discord_links')).rows[0].category_id,id(10))
    assert.equal(bot.rooms,1)
  })

  it('이름 일부만 일치하는 캠퍼스나 반별 역할과 캠퍼스 역할이 동시에 맞는 건은 보류한다',async()=>{
    for (const [index,label] of ['검수','검수관'].entries()){
      const cfg=campusConfig()
      cfg.classes.main.label=label
      if(index) cfg.classes.sat={...config.classes.sat,roleId:id(21),categoryId:id(24)}
      const reg=await onsite({name:index?'중복 학생':'대조 학생',studentPhone:'0100000333'+index})
      await connect(reg,{...user,id:id(22+index)})
      assert.equal(await run(scope,cfg),'review')
      assert.equal((await db.query('SELECT issue FROM regular27.discord_links WHERE registration_id=$1',[reg.id])).rows[0].issue,'settings')
    }
    assert.equal(bot.invites+bot.roles+bot.rooms,0)
  })

  it('같은 캠퍼스의 두 반은 사전 점검에서 같은 역할과 여유 공간을 사용한다',async()=>{
    const cfg=campusConfig()
    const next=structuredClone(offer)
    next.sections.push({...next.sections.find(s=>s.classId==='sat'),classId:'sun',schedule:'일요일 오후'})
    await db.query('UPDATE regular27.intake SET offer=$1',[JSON.stringify(next)])
    const name=(await db.query('SELECT current_database() AS name')).rows[0].name
    let reads=0
    const check=command=>cli.run([command,name],{REGULAR27_DATABASE_NAME:name,REGULAR27_SHEET_ID:sheet,
      REGULAR27_DISCORD_CONFIG:JSON.stringify(cfg),REGULAR27_DISCORD_BOT_TOKEN:'fixture'},{
      withClient:fn=>fn(db),makeProvider:()=>({
        async inspectServer(ids){
          reads++
          assert.deepEqual(ids,[id(4),id(10)])
          return {serverRemaining:50,categories:ids.map((categoryId,i)=>({categoryId,remaining:[5,3][i]}))}
        },
      }),
    })
    const report=await check('check')
    assert.equal(report.configured,true)
    assert.deepEqual(report.classes.map(c=>[c.classId,c.mapped]),[['online',true],['sat',true],['sun',true]])
    assert.equal(reads,0)
    const result=await check('preflight')
    assert.equal(result.remaining,8)
    assert.equal(result.hasSpace,true)
    assert.deepEqual(result.classes,[{classId:'online',remaining:5},{classId:'sat',remaining:3},{classId:'sun',remaining:3}])
    // A campus labelled "온라인" cannot stand in for the online course.
    cfg.classes.extra={...cfg.classes.online,match:'campus'}
    delete cfg.classes.online
    assert.equal((await check('check')).classes.find(c=>c.classId==='online').mapped,false)
    await assert.rejects(check('preflight'),/MAPPING_REQUIRED/)
    delete cfg.classes.extra
    cfg.classes.online={...config.classes.online,categoryId:cfg.categoryId}
    cfg.classes.main.label='검수관 별관'
    assert.equal((await check('check')).configured,false)
    await assert.rejects(check('preflight'),/MAPPING_REQUIRED/)
    cfg.classes.main.label='검수관'
    cfg.classes.sat={...config.classes.sat,roleId:id(21),categoryId:id(24)}
    const conflict=await check('check')
    assert.equal(conflict.configured,false)
    assert.deepEqual(conflict.classes.map(c=>[c.classId,c.mapped]),[['online',true],['sat',false],['sun',true]])
    await assert.rejects(check('preflight'),/MAPPING_REQUIRED/)
    delete cfg.classes.sat
    cfg.classes.second={...cfg.classes.main,roleId:id(21),categoryId:id(24)}
    assert.throws(()=>discordSettings(cfg))
    await assert.rejects(check('preflight'))
    assert.equal(reads,1)
  })

  it('온라인은 첫 결제 확인 뒤만 발급된다. 대치온·명단 반영을 기다리지 않고 온라인 역할만 준다',async()=>{
    const input={classId:'online',student,payerPhone:'01000002222'}
    const q=await previewWeb(db,input)
    const reg=await registerWeb(db,randomUUID(),input,q.snapshot,
      {productId:offer.productId,version:offer.revision,agreed:true})
    const studentKey='R27-008'
    assert.equal((await getLink({...reg,studentKey})).status,409)
    let sent
    const payment={accountId:'fixture',send:async bill=>{sent=bill;return 'SENT'},
      read:async()=>({state:'F',billId:sent.billId,amountWon:sent.amountWon,paidAt:new Date().toISOString()})}
    await sendNextBill(db,payment,{studentKey})
    assert.equal((await getLink({...reg,studentKey})).status,409)
    await db.query('UPDATE regular27.bills SET next_check=now()')
    assert.equal(await pollNextPayment(db,payment,{studentKey}),'paid')
    const session=await connect({...reg,studentKey})
    bot.status='member'
    assert.equal(await run(),'ready')
    assert.deepEqual(bot.grant,{who:user.id,role:config.classes.online.roleId})
    assert.equal(bot.invites,0)
    assert.equal((await readDiscord(db,session)).lms,'pending')
    assert.equal((await db.query('SELECT count(*)::int n FROM regular27.bills')).rows[0].n,1)
  })

  it('현장 확정 후 학생의 계정 지정 초대·입장·규칙 동의·반 역할·비공개방 생성 순서를 지킨다',async()=>{
    const reg=await onsite()
    assert.equal((await board()).registrations[0].discord.status,'waiting')
    const response=await getLink(reg)
    assert.equal(response.status,201)
    assert.match(response.headers.get('Cache-Control'),/no-store/)
    const {url}=await response.json()
    const token=new URL(url).hash.slice(6)
    const {session,confirmation}=await login(token)
    assert.equal(await run(),'empty')
    assert.equal((await confirmDiscord(db,session,user.id,confirmation)).status,'checking')
    assert.equal(await run(),'invite')
    assert.equal((await readDiscord(db,session)).inviteUrl,'https://discord.gg/example')
    assert.equal((await checkDiscord(db,session)).status,'invite')
    await assert.rejects(checkDiscord(db,session),{code:'wait'})
    assert.equal(await run(),'invite')
    assert.equal(bot.invites,1)
    assert.equal(bot.roles,0)
    bot.status='rules'
    await due()
    assert.equal(await run(),'rules')
    assert.equal(bot.rooms,0)
    assert.equal((await readDiscord(db,session)).inviteUrl,undefined)
    bot.status='member'
    await due()
    assert.equal(await run(),'ready')
    assert.equal((await readDiscord(db,session)).roomUrl,'https://discord.com/channels/'+id(1)+'/'+id(12))
    assert.equal((await board()).registrations[0].discord.roomId,id(12))
    assert.deepEqual(bot.grant,{who:user.id,role:config.classes.sat.roleId})
    assert.equal(bot.target.marker,'regular27:'+reg.id)
    assert.equal(bot.target.name,'r27-008-개인관리방')
    assert.equal(await run(),'empty')
    assert.equal(bot.rooms,1)
    await assert.rejects(openDiscord(db,token))
    const data=JSON.stringify(await board())
    assert.ok(!data.includes(token) && !data.includes('discord.gg') && !data.includes(session))
    assert.equal((await db.query('SELECT count(*)::int n FROM regular27.bills')).rows[0].n,0)
  })

  it('다른 관리자 출처, 명단, 학생키, 로그아웃은 발급을 막고 새 링크가 이전 세션을 폐기한다',async()=>{
    const r=await onsite()
    assert.equal((await getLink(r,false,{...admin,authed:async()=>false})).status,401)
    assert.equal((await getLink(r,false,{...admin,origin:'https://other.example.test'})).status,403)
    assert.equal((await getLink(r,false,{...admin,discordSheet:'other'})).status,503)
    assert.equal((await getLink({...r,studentKey:'R27-009'})).status,409)
    const link=await issueDiscord(db,r.id,r.studentKey,false)
    const first=await login(link.token)
    assert.equal((await getLink(r)).status,409)
    const next=await connect(r,user,true)
    await assert.rejects(confirmDiscord(db,first.session,user.id,first.confirmation))
    await assert.rejects(openDiscord(db,link.token))
    bot.status='assigned'
    assert.equal(await run(),'ready')
    const replacement=await issueDiscord(db,r.id,r.studentKey,true)
    await assert.rejects(readDiscord(db,next))
    await assert.rejects(login(replacement.token,{...user,id:id(13)}))
    const current=await login(replacement.token)
    assert.equal((await confirmDiscord(db,current.session,user.id,current.confirmation)).status,'checking')
    assert.equal(await run(),'ready')
    assert.equal(await run(),'empty')
    assert.equal(bot.roles,0)
    assert.equal(bot.rooms,1)
  })

  it('같은 디스코드 계정을 두 학생이 연결할 수 없다',async()=>{
    await connect(await onsite())
    const other=await onsite({name:'다른 학생',studentPhone:'01000002222'})
    await assert.rejects(connect(other),{code:'conflict'})
    assert.equal((await db.query('SELECT count(*)::int n FROM regular27.discord_links WHERE bound_at IS NOT NULL')).rows[0].n,1)
  })

  it('작업자보다 디스코드 시계가 앞서도 정확한 만료 시각으로 한 번만 초대하고 입장 후 한 번만 등록한다',async()=>{
    const session=await connect(await onsite())
    const created=Date.now()+2000
    const expiresAt=new Date(created+900000).toISOString()
    bot.invite=async()=>{
      bot.invites++
      return {code:'only_once',createdAt:new Date(created).toISOString(),expiresAt}
    }
    assert.equal(await run(),'invite')
    const view=await readDiscord(db,session)
    assert.equal(view.inviteUrl,'https://discord.gg/only_once')
    assert.equal(view.expiresAt,expiresAt)
    await due()
    assert.equal(await run(),'invite')
    bot.status='member'
    await due()
    assert.equal(await run(),'ready')
    assert.equal(await run(),'empty')
    assert.deepEqual([bot.invites,bot.roles,bot.rooms],[1,1,1])
  })

  it('수명이 15분을 초과한 초대는 저장하거나 다시 발급하지 않는다',async()=>{
    const session=await connect(await onsite())
    bot.invite=async()=>{
      bot.invites++
      const created=Date.now()-1000
      return {code:'invalid',createdAt:new Date(created).toISOString(),expiresAt:new Date(created+900001).toISOString()}
    }
    assert.equal(await run(),'review')
    assert.equal((await readDiscord(db,session)).inviteUrl,undefined)
    await checkDiscord(db,session)
    assert.equal(await run(),'empty')
    assert.deepEqual([bot.invites,bot.roles,bot.rooms],[1,0,0])
  })

  it('초대 만료 후 자동 재발급하지 않고 학생의 확인 요청에서만 한 번 더 발급한다',async()=>{
    const session=await connect(await onsite())
    assert.equal(await run(),'invite')
    await db.query("UPDATE regular27.discord_links SET invite_until=now()-interval '1 second',next_try=now()")
    assert.equal((await readDiscord(db,session)).inviteUrl,undefined)
    assert.equal(await run(),'invite')
    assert.equal(await run(),'empty')
    assert.equal(bot.invites,1)
    await checkDiscord(db,session)
    assert.equal(await run(),'invite')
    assert.equal(bot.invites,2)
  })

  it('저장된 개인방이 사라지면 재발급 후 조회만 하며 다시 열지 않는다',async()=>{
    const reg=await onsite()
    await connect(reg)
    bot.status='member'
    assert.equal(await run(),'ready')
    bot.existing=null
    const session=await connect(reg,user,true)
    assert.equal(await run(),'review')
    assert.equal((await readDiscord(db,session)).roomUrl,undefined)
    assert.equal(bot.rooms,1)
    assert.equal(bot.roles,1)
  })

  it('관리자 재확인은 기존 방과 역할만 대조하고 닫힌 방은 재생성하지 않는다',async()=>{
    const reg=await onsite()
    await connect(reg)
    bot.status='member'
    assert.equal(await run(),'ready')
    const request=async(key=reg.studentKey,source=origin)=>regularDiscordAdmin(new Request(origin,{
      method:'PATCH',headers:{Origin:source,'Content-Type':'application/json'},
      body:JSON.stringify({registrationId:reg.id,studentKey:key,recheck:true}),
    }),{...admin,recovery:true})
    assert.equal((await request()).status,409)
    bot.existing=null
    await connect(reg,user,true)
    assert.equal(await run(),'review')
    assert.equal((await request('R27-099')).status,409)
    assert.equal((await request(reg.studentKey,'https://invalid.example')).status,403)
    assert.equal((await request()).status,200)
    assert.equal((await request()).status,409)
    assert.equal(await run(),'review')
    bot.existing=id(12)
    assert.equal((await request()).status,200)
    assert.equal(await run(),'ready')
    assert.equal(bot.invites,0)
    assert.equal(bot.roles,1)
    assert.equal(bot.rooms,1)
  })

  const resume=(reg,action={resumeSetup:true},ports={})=>regularDiscordAdmin(new Request(origin,{
    method:'PATCH',headers:{Origin:origin,'Content-Type':'application/json'},
    body:JSON.stringify({registrationId:reg.id,studentKey:reg.studentKey,...action}),
  }),{...admin,recovery:true,...ports})
  const recovery=async()=> (await (await regularAdmin(new Request(origin),{...admin,recovery:true})).json())
    .registrations[0].recovery
  for (const mode of ['회원 조회','방 부족','역할 부여 뒤 방 부족']) {
    it(mode+' 장애 복구 후 관리자가 승인한 최초 연결만 재개하며 역할과 방을 중복 생성하지 않는다',async()=>{
      const reg=await onsite()
      await connect(reg)
      bot.status='member'
      const original={...bot}
      const full=async()=>{throw new DiscordProviderError('room',true,60,true)}
      if(mode==='회원 조회') bot.member=async()=>{throw new DiscordProviderError('network',true,10,true)}
      else if(mode==='방 부족') bot.planRoom=full
      else bot.createRoom=async()=>{bot.planRoom=full;return full()}
      for(let n=1;n<=5;n++){
        await due()
        assert.equal(await run(),n<5?'pending':'review')
      }
      const info=await recovery()
      assert.equal(info.canRecheck,undefined)
      assert.equal(info.canResumeSetup,true)
      assert.equal((await resume(reg,{recheck:true})).status,409)
      assert.equal((await resume(reg,{recheck:true,resumeSetup:true})).status,400)
      assert.equal((await resume(reg,undefined,{authed:async()=>false})).status,401)
      assert.equal((await resume({...reg,studentKey:'R27-999'})).status,409)
      assert.equal((await resume(reg,{paused:true})).status,200)
      assert.equal((await recovery()).canResumeSetup,undefined)
      assert.equal((await resume(reg)).status,409)
      assert.equal((await resume(reg,{paused:false})).status,200)
      assert.equal(await run(),'empty')
      bot.member=original.member
      bot.planRoom=original.planRoom
      bot.createRoom=original.createRoom
      const accepted=await resume(reg)
      assert.deepEqual(await accepted.json(),{recheck:true})
      assert.equal((await resume(reg)).status,409)
      assert.equal(await run(),'ready')
      assert.equal(await run(),'empty')
      assert.deepEqual([bot.invites,bot.roles,bot.rooms],[0,1,1])
    })
  }

  it('초대·역할·방 쓰기 결과가 불명확한 경우 최초 연결 재개가 쓰기를 반복하지 않는다',async()=>{
    const reg=await onsite()
    await connect(reg)
    await db.query(`UPDATE regular27.discord_links SET state='review',next_try=NULL,issue='room',
      failures=4,role_started=true,room_started=true,guild_id=$1,role_id=$2,category_id=$3`,
      [config.guildId,config.classes.sat.roleId,config.classes.sat.categoryId])
    assert.equal((await recovery()).canRecheck,true)
    assert.equal((await resume(reg)).status,409)
    await db.exec("UPDATE regular27.discord_links SET room_started=false,issue='invite'")
    assert.equal((await resume(reg)).status,409)
    await db.exec("UPDATE regular27.discord_links SET issue='network'")
    bot.status='member'
    assert.equal((await resume(reg)).status,200)
    assert.equal(await run(),'review')
    assert.equal((await resume(reg)).status,409)
    assert.deepEqual([bot.invites,bot.roles,bot.rooms],[0,0,0])
  })

  it('회원 조회 재개 때 서버 미가입이면 초대를 자동으로 만들지 않는다',async()=>{
    const reg=await onsite()
    await connect(reg)
    const member=bot.member
    bot.member=async()=>{throw new DiscordProviderError('network',true,10,true)}
    for(let n=0;n<5;n++){await due();await run()}
    bot.member=member
    assert.equal((await resume(reg)).status,200)
    assert.equal(await run(),'invite')
    assert.equal(await run(),'empty')
    assert.deepEqual([bot.invites,bot.roles,bot.rooms],[0,0,0])
  })

  it('다른 반 설정, 운영진 계정이나 불분명한 회원 조회를 미가입으로 간주하지 않는다',async()=>{
    const reg=await onsite()
    await connect(reg)
    const changed=structuredClone(config)
    changed.classes.sat.label='검수관 · 일요일'
    assert.equal(await run(scope,changed),'review')
    await connect(await onsite({name:'담당자',studentPhone:'01000003333'}),{...user,id:id(7)})
    assert.equal(await run(),'review')
    await connect(await onsite({name:'신규',studentPhone:'01000004444'}),{...user,id:id(14)})
    bot.member=async()=>{throw new DiscordProviderError('network',true)}
    assert.equal(await run(),'pending')
    assert.equal(bot.invites+bot.roles+bot.rooms,0)
  })

  for(const exists of [true,false]) {
    it('방 생성 응답 유실 시 '+(exists?'기존 방만 찾아 연결한다':'방을 재생성하지 않는다'),async()=>{
      await connect(await onsite())
      bot.status='member'
      bot.createRoom=async()=>{
        bot.rooms++
        if (exists) bot.existing=id(12)
        throw new DiscordProviderError('network')
      }
      assert.equal(await run(),exists?'ready':'review')
      assert.equal(await run(),'empty')
      assert.equal(bot.rooms,1)
    })
  }

  it('중복 실행은 진행 중인 작업을 가져가지 않으며 중단된 방 쓰기를 반복하지 않는다',async()=>{
    await connect(await onsite())
    bot.status='assigned'
    let nested
    bot.createRoom=async()=>{
      bot.rooms++
      nested=await run()
      await db.query("UPDATE regular27.discord_links SET lease_until=now()-interval '1 second'")
      return id(12)
    }
    assert.equal(await run(),'stale')
    assert.equal(nested,'empty')
    assert.equal(await run(),'review')
    assert.equal(bot.rooms,1)
  })

  it('초대 작성 전 제한 응답은 대기하며 회원 확인 버튼으로 대기 시간을 줄일 수 없다',async()=>{
    const session=await connect(await onsite())
    const invite=bot.invite
    bot.invite=async()=>{throw new DiscordProviderError('network',true,60,true)}
    assert.equal(await run(),'pending')
    assert.equal((await checkDiscord(db,session)).status,'invite')
    assert.equal(await run(),'empty')
    await due()
    bot.invite=invite
    assert.equal(await run(),'invite')
    assert.equal(bot.invites,1)
  })

  it('반별 예비 카테고리는 명시된 순서만 허용하며 역할 ID와 중복된 설정을 차단한다',()=>{
    const cfg=discordSettings({...config,fallbackCategoryIds:[id(31),id(32)]})
    assert.deepEqual(roomCategories(cfg,cfg.classes.online),[id(4),id(31),id(32)])
    assert.deepEqual(roomCategories(cfg,cfg.classes.sat),[id(10)])
    for (const bad of [[id(4)],[id(31),id(31)],[id(9)],[id(6)],[id(3)],['invalid']]) {
      assert.throws(()=>discordSettings({...config,fallbackCategoryIds:bad}))
    }
  })

  it('지정한 예비 카테고리에 한 번만 생성하고, 나중에 앞쪽이 비어도 기존 위치에서 확인한다',async()=>{
    const cfg=structuredClone(config),reg=await onsite()
    cfg.classes.sat.fallbackCategoryIds=[id(31),id(32)]
    await connect(reg)
    bot.status='member'
    const visits=[]
    let plans=0
    bot.planRoom=async(_target,ids)=>{
      plans++
      assert.deepEqual(ids,[id(10),id(31),id(32)])
      return id(31)
    }
    const step=()=>runNextDiscord(db,cfg,options=>{visits.push(options.categoryId);return bot},scope)
    assert.equal(await step(),'ready')
    assert.equal((await db.query('SELECT category_id FROM regular27.discord_links')).rows[0].category_id,id(31))
    await connect(reg,user,true)
    assert.equal(await step(),'ready')
    assert.deepEqual(visits,[id(10),id(31),id(31)])
    assert.deepEqual([plans,bot.roles,bot.rooms],[1,1,1])
    cfg.classes.sat.fallbackCategoryIds=[id(32)]
    await connect(reg,user,true)
    assert.equal(await step(),'review')
    assert.equal(bot.rooms,1)
  })

  it('빈 자리가 없으면 반 역할 부여 전에 대기하고, 쓰기 전 다른 학생이 선점하면 안전하게 재배정한다',async()=>{
    const cfg=structuredClone(config)
    cfg.classes.sat.fallbackCategoryIds=[id(31)]
    const session=await connect(await onsite())
    bot.status='member'
    let plans=0
    bot.planRoom=async(_target,ids)=>{
      if (++plans===1) throw new DiscordProviderError('room',true,60,true)
      return ids[plans-2]
    }
    assert.equal(await run(scope,cfg),'pending')
    assert.equal((await readDiscord(db,session)).status,'creating')
    assert.deepEqual([bot.roles,bot.rooms],[0,0])
    await due()
    const create=bot.createRoom
    bot.createRoom=async()=>{throw new DiscordProviderError('room',true,15,true)}
    assert.equal(await run(scope,cfg),'pending')
    await due()
    bot.createRoom=create
    assert.equal(await run(scope,cfg),'ready')
    assert.deepEqual([bot.roles,bot.rooms],[1,1])
    assert.equal((await db.query('SELECT category_id FROM regular27.discord_links')).rows[0].category_id,id(31))
  })

  it('방 생성 응답 유실 후 선택했던 예비 카테고리만 재조회한다',async()=>{
    const cfg=structuredClone(config)
    cfg.classes.sat.fallbackCategoryIds=[id(31)]
    await connect(await onsite())
    bot.status='assigned'
    let plans=0
    bot.planRoom=async()=>{plans++;return id(31)}
    bot.createRoom=async()=>{
      bot.rooms++
      bot.findRoom=async()=>{throw new DiscordProviderError('network',true)}
      throw new DiscordProviderError('network')
    }
    assert.equal(await run(scope,cfg),'pending')
    await due()
    bot.findRoom=async()=>null
    assert.equal(await run(scope,cfg),'review')
    assert.deepEqual([plans,bot.rooms],[1,1])
  })

  it('사전 점검은 반끼리 공유하는 자리를 한 번만 세고 서버 한도와 명단을 확인한다',async()=>{
    const name=(await db.query('SELECT current_database() AS name')).rows[0].name
    const cfg=structuredClone(config)
    cfg.fallbackCategoryIds=[id(31)]
    cfg.classes.sat.fallbackCategoryIds=[id(31)]
    const env={REGULAR27_DATABASE_NAME:name,REGULAR27_SHEET_ID:sheet,
      REGULAR27_DISCORD_CONFIG:JSON.stringify(cfg),REGULAR27_DISCORD_BOT_TOKEN:'fixture'}
    let reads=0,serverRemaining=20
    const deps={withClient:fn=>fn(db),makeProvider:()=>({
      async inspectServer(ids){
        reads++
        assert.deepEqual(ids,[id(4),id(31),id(10)])
        return {serverRemaining,categories:ids.map((categoryId,i)=>({categoryId,remaining:[1,7,2][i]}))}
      },
    })}
    const inspect=()=>cli.run(['preflight',name],env,deps)
    assert.deepEqual(await inspect(),{serverRemaining:20,remaining:10,hasSpace:true,classes:[
      {classId:'online',remaining:8},{classId:'sat',remaining:9},
    ]})
    serverRemaining=3
    assert.equal((await inspect()).remaining,3)
    serverRemaining=0
    assert.equal((await inspect()).hasSpace,false)
    await assert.rejects(cli.run(['preflight',name],{...env,REGULAR27_SHEET_ID:'other'},deps))
    cfg.classes.sat.label='잘못된 반'
    env.REGULAR27_DISCORD_CONFIG=JSON.stringify(cfg)
    await assert.rejects(inspect(),/MAPPING_REQUIRED/)
    assert.equal(reads,3)
  })

  it('안전 점검은 외부 호출을 하지 않고 단일 실행은 정확한 DB·명단·등록·관리·계정 번호를 요구한다',async()=>{
    const reg=await onsite()
    await connect(reg)
    const name=(await db.query('SELECT current_database() AS name')).rows[0].name
    const env={REGULAR27_DATABASE_NAME:name,REGULAR27_SHEET_ID:sheet,
      REGULAR27_DISCORD_CONFIG:JSON.stringify(config),REGULAR27_DISCORD_BOT_TOKEN:'dummy'}
    const deps={withClient:fn=>fn(db),makeProvider:()=>bot}
    const one=['one',name,reg.studentKey,reg.id,user.id]
    assert.equal((await cli.run(['check',name],env,deps)).configured,true)
    await assert.rejects(cli.run(one,env,deps),/BOT_DISABLED/)
    env.REGULAR27_DISCORD_BOT_ENABLED='true'
    await assert.rejects(cli.run(['worker',name],env,deps),/LOOP_DISABLED/)
    await assert.rejects(cli.run(one,{...env,REGULAR27_SHEET_ID:'different'},deps))
    for(const n of [2,3,4]){
      const wrong=one.slice()
      wrong[n]=n===2?'R27-010':n===3?randomUUID():id(15)
      assert.equal((await cli.run(wrong,env,deps)).discord,'empty')
    }
    assert.equal(bot.invites,0)
    assert.equal((await cli.run(one,env,deps)).discord,'invite')
  })
})

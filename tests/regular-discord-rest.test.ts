import test from 'node:test'
import assert from 'node:assert/strict'
import { DiscordProviderError, type DiscordConfig } from '../lib/regular/discord-contract'
import { discordBot } from '../lib/regular/discord-rest'

const id=(n:number)=>'1234567890123456'+String(n).padStart(2,'0')
const cfg:DiscordConfig={guildId:id(1),botId:id(2),categoryId:id(3),entryChannelId:id(4),
  coachRoleId:id(5),ascenderRoleId:id(6),classRoles:{online:id(7),daegu:id(8)},protectedUserIds:[id(9)]}
const target={userId:id(10),roleId:id(7),name:'r27-008-개인관리방',marker:'regular27:00000000-0000-4000-8000-000000000008'}
const guild='/guilds/'+cfg.guildId,student=guild+'/members/'+target.userId,rooms=guild+'/channels'
const entry='/channels/'+cfg.entryChannelId,postInvite='POST '+entry+'/invites',targets='/invites/abc_27/target-users'
const member={user:{id:target.userId},pending:false,roles:[] as string[]}
const assigned={...member,roles:[target.roleId]}
const unknown=()=>Response.json({code:10007},{status:404})
const lobby={id:cfg.entryChannelId,guild_id:cfg.guildId,type:0,name:'안내',
  permission_overwrites:[{id:cfg.guildId,type:0,deny:'2049',allow:'66560'}]}
const category={id:cfg.categoryId,type:4,guild_id:cfg.guildId,name:'정규'}
const room={id:id(15),guild_id:cfg.guildId,type:0,name:target.name,topic:target.marker,parent_id:cfg.categoryId,
  permission_overwrites:[
    {type:0,id:cfg.guildId,deny:'1024',allow:'0'},
    ...[cfg.coachRoleId,cfg.ascenderRoleId].map(id=>({type:0,id,deny:'0',allow:'68608'})),
    {type:1,id:target.userId,deny:'103079346177',allow:'68608'},
  ]}

function fixture(config=cfg) {
  const role=(n:number,position:number,permissions='0')=>({id:id(n),position,permissions,managed:false})
  const botRole={...role(12,5,'8'),managed:true,tags:{bot_id:cfg.botId}}
  const classRole=role(7,1)
  const info={id:cfg.guildId,owner_id:id(11),features:['MEMBER_VERIFICATION_GATE_ENABLED'],
    roles:[role(1,0,'68609'),role(5,7),role(6,6),classRole,role(8,2),botRole,role(13,3,'8')]}
  const invite={code:'abc_27',guild:{id:cfg.guildId},channel:{id:cfg.entryChannelId},temporary:false,
    uses:0,max_age:900,max_uses:1,created_at:new Date(Date.now()-1000).toISOString(),
    expires_at:new Date(Date.now()+890000).toISOString()}
  const bot={id:cfg.botId,bot:true}
  const replies:Record<string,unknown>={
    '/users/@me':bot,[guild]:info,[guild+'/members/'+cfg.botId]:{user:bot,roles:[botRole.id]},
    [student]:member,['/users/'+target.userId]:member.user,[entry]:lobby,[postInvite]:invite,
    [targets]:()=>new Response('user_id\r\n'+target.userId+'\r\n'),[rooms]:[category],
    ['POST '+rooms]:room,['/channels/'+room.id]:room,
    ['PUT '+student+'/roles/'+target.roleId]:()=>new Response(null,{status:204}),
  }
  const calls:{key:string;body:unknown}[]=[]
  const api=discordBot(config,'test-only',async (input,options)=>{
    const path=String(input).replace(/^https:\/\/discord\.com\/api\/v10\//,'/')
    const key=options?.method==='GET'?path:options?.method+' '+path
    if (options?.redirect!=='error' || new Headers(options.headers).get('Authorization')!=='Bot test-only')
      throw new Error('untrusted transport')
    calls.push({key,body:options.body?JSON.parse(String(options.body)):undefined})
    const reply=replies[key]
    if (reply===undefined) throw new Error('unexpected route')
    return typeof reply==='function'?reply():Response.json(reply)
  })
  return {api,replies,calls,info,invite,botRole,classRole,
    writes:()=>calls.filter(c=>c.key.startsWith('POST ') || c.key.startsWith('PUT ')),
    member:()=>api.member(target.userId,target.roleId),issue:()=>api.invite(target.userId)}
}

test('미가입은 대상 회원의 Discord 404 / 10007 응답만 인정한다',async()=>{
  const f=fixture()
  f.replies[student]=unknown
  assert.equal(await f.member(),'absent')
  for (const reply of [null,{},()=>Response.json({code:10004},{status:404}),
    ()=>Response.json({code:10007},{status:403}),()=>new Response(null,{status:503})]) {
    f.replies[student]=reply
    await assert.rejects(f.member(),DiscordProviderError)
  }
  f.replies[student]=()=>new Response(null,{status:429,headers:{'Retry-After':'2.1'}})
  await assert.rejects(f.member(),{code:'network',retryable:true,retrySeconds:3})
  assert.deepEqual(f.writes(),[])
})

test('규칙 동의를 재조회하고 해당 반 역할만 한 번 추가한다',async()=>{
  const f=fixture()
  for (const pending of [true,undefined]) {
    f.replies[student]={...member,pending}
    assert.equal(await f.member(),'rules')
    await assert.rejects(f.api.addRole(target.userId,target.roleId),DiscordProviderError)
  }
  f.replies[student]=member
  assert.equal(await f.member(),'member')
  await f.api.addRole(target.userId,target.roleId)
  f.replies[student]=assigned
  assert.equal(await f.member(),'assigned')
  await f.api.addRole(target.userId,target.roleId)
  assert.deepEqual(f.writes(),[{key:'PUT '+student+'/roles/'+target.roleId,body:undefined}])
})

test('운영진·봇·관리자·다른 계정·미확인 역할 또는 다른 반은 학생 권한을 받지 못한다',async()=>{
  const f=fixture()
  for (const userId of [cfg.botId,cfg.protectedUserIds[0],f.info.owner_id,'../wrong']) {
    await assert.rejects(f.api.addRole(userId,target.roleId),{code:'identity'})
  }
  for (const value of [{user:{id:id(19)}},{user:{...member.user,bot:true}},{user:{...member.user,system:true}},
    {communication_disabled_until:new Date(Date.now()+60000).toISOString()},
    ...[cfg.coachRoleId,cfg.ascenderRoleId,id(13),id(18),id(8)].map(role=>({roles:[role]}))]) {
    f.replies[student]={...member,...value}
    await assert.rejects(f.api.addRole(target.userId,target.roleId),DiscordProviderError)
  }
  assert.deepEqual(f.writes(),[])
})

test('반 역할 중복·누락, 봇 직급, 관리 권한, 관리자 역할과 다른 봇 토큰을 검사한다',async()=>{
  const invalid:DiscordConfig['classRoles'][]=[{online:id(7),other:id(7)},{online:id(5)},{online:id(13)},
    {online:id(7),other:cfg.coachRoleId}]
  for (const classRoles of invalid) {
    await assert.rejects(fixture({...cfg,classRoles}).member(),{code:'role'})
  }
  for (const change of [{position:5},{managed:true},{permissions:'8'},{permissions:'268435456'},
    {permissions:'1099511627776'}]) {
    const f=fixture()
    Object.assign(f.classRole,change)
    await assert.rejects(f.api.addRole(target.userId,target.roleId),{code:'role'})
    assert.deepEqual(f.writes(),[])
  }
  const f=fixture()
  f.replies['/users/@me']={bot:true,id:id(18)}
  await assert.rejects(f.member(),{code:'auth'})
  const weak=fixture()
  weak.botRole.permissions='68608'
  await assert.rejects(weak.member(),{code:'auth'})
})

test('기본 역할의 일반 권한으로 학생을 직원으로 단정하지 않고 공지 역할의 추가 권한은 차단한다',async()=>{
  for (const bit of [17,51,52]) {
    const permissions=String(BigInt(1)<<BigInt(bit))
    const ordinary=fixture()
    ordinary.info.roles[0].permissions=permissions
    assert.equal(await ordinary.member(),'member')
    const elevated=fixture()
    elevated.classRole.permissions=permissions
    await assert.rejects(elevated.member(),{code:'role'})
  }
  const unsafe=fixture()
  unsafe.info.roles[0].permissions='8'
  await assert.rejects(unsafe.member(),{code:'role'})
})

test('지정 계정 한 명의 15분·1회 초대만 요청하고 별도 CSV 검증 후 반환한다',async()=>{
  const f=fixture()
  f.replies[student]=unknown
  f.replies[postInvite]={...f.invite,roles:null}
  assert.deepEqual(await f.issue(),{code:f.invite.code,createdAt:f.invite.created_at,expiresAt:f.invite.expires_at})
  assert.deepEqual(f.writes(),[{key:postInvite,body:{target_user_ids:[target.userId],max_age:900,
    max_uses:1,unique:true,temporary:false}}])
  assert.equal(f.calls.at(-1)?.key,targets)
  assert.ok(!f.calls.some(c=>c.key===entry+'/invites'))
})

test('서버 시계 차이로 남은 시간이 15분을 조금 넘어 보여도 디스코드의 실제 발급 기간을 검사한다',async t=>{
  t.mock.method(Date,'now',()=>Date.parse('2027-01-02T13:14:59.178Z'))
  const f=fixture()
  f.replies[student]=unknown
  const created_at='2027-01-02T13:15:00.961264+00:00',expires_at='2027-01-02T13:30:00+00:00'
  const full={...f.invite,created_at,expires_at}
  f.replies[postInvite]=full
  const expected=new Date(expires_at).toISOString()
  assert.deepEqual(await f.issue(),{code:full.code,createdAt:created_at,expiresAt:expected})
  assert.equal(f.writes().length,1)
  assert.equal(f.calls.at(-1)?.key,targets)

  const partial=fixture()
  partial.replies[student]=unknown
  partial.replies[postInvite]={...full,created_at:undefined,max_uses:undefined}
  partial.replies[entry+'/invites']=[{...full,created_at:'2027-01-02T13:15:00.961000+00:00'}]
  assert.equal((await partial.issue()).expiresAt,expected)
  assert.equal(partial.writes().length,1)
  assert.equal(partial.calls.at(-1)?.key,targets)
})

test('초대 수명이 실제로 15분을 넘거나 발급 시각이 과도하게 앞서면 표시하지 않는다',async t=>{
  const now=Date.now()
  t.mock.method(Date,'now',()=>now)
  for (const [start,end] of [[0,900000],[2000,902000],[-2000,898001],[6000,899000],[1000,1000],[-900000,0]]) {
    const f=fixture()
    f.replies[student]=unknown
    f.replies[postInvite]={...f.invite,created_at:new Date(now+start).toISOString(),expires_at:new Date(now+end).toISOString()}
    if (end-start===900000 && end>0) await f.issue()
    else await assert.rejects(f.issue(),{code:'invite',beforeWrite:false})
    assert.equal(f.writes().length,1)
  }
})

test('초대 생성 응답에 사용 조건이 없으면 같은 채널·코드의 메타데이터와 대상까지 확인한다',async()=>{
  const f=fixture()
  f.replies[student]=unknown
  const {code,guild,channel,expires_at}=f.invite
  f.replies[postInvite]={type:0,code,guild,guild_id:cfg.guildId,channel,expires_at,roles:null}
  f.replies[entry+'/invites']=[{code:'another',max_uses:0},{...f.invite,roles:null}]
  assert.deepEqual(await f.issue(),{code,createdAt:f.invite.created_at,expiresAt:expires_at})
  assert.deepEqual(f.calls.slice(-3).map(c=>c.key),[postInvite,entry+'/invites',targets])
  for (const entries of [[],[f.invite,f.invite],[{...f.invite,code:'another'}],
    [{...f.invite,max_uses:0}],[{...f.invite,guild_id:id(18)}],[{...f.invite,inviter:{id:id(18)}}],
    [{...f.invite,expires_at:null}],[{...f.invite,expires_at:new Date(Date.parse(expires_at)-1000).toISOString()}]]) {
    f.replies[entry+'/invites']=entries
    await assert.rejects(f.issue(),{code:'invite',beforeWrite:false})
  }
})

test('요청 전 조회 실패와 요청 제한은 처리 결과가 불확실한 쓰기 오류와 구분한다',async()=>{
  const limit=()=>Response.json({retry_after:9.1},{status:429})
  const unavailable=()=>new Response(null,{status:503})
  const f=fixture()
  f.replies[student]=unknown
  f.replies[entry]=unavailable
  await assert.rejects(f.issue(),{retryable:true,beforeWrite:true})
  f.replies[entry]=lobby
  f.replies[postInvite]=limit
  await assert.rejects(f.issue(),{retryable:true,retrySeconds:10,beforeWrite:true})
  f.replies[postInvite]=unavailable
  await assert.rejects(f.issue(),{retryable:false,beforeWrite:false})
  f.replies[postInvite]=f.invite
  f.replies[targets]=limit
  await assert.rejects(f.issue(),{retryable:true,retrySeconds:10,beforeWrite:false})
  f.replies[postInvite]={...f.invite,max_uses:undefined}
  f.replies[entry+'/invites']=unavailable
  await assert.rejects(f.issue(),{retryable:true,beforeWrite:false})
})

test('역할·방의 사전 조회 및 쓰기 요청이 429로 거절된 경우만 변경 전으로 분류한다',async()=>{
  const limit=()=>new Response(null,{status:429,headers:{'Retry-After':'3'}})
  const f=fixture()
  f.replies[student]=limit
  const add=()=>f.api.addRole(target.userId,target.roleId)
  await assert.rejects(add(),{retryable:true,beforeWrite:true})
  f.replies[student]=member
  f.replies['PUT '+student+'/roles/'+target.roleId]=limit
  await assert.rejects(add(),{retryable:true,beforeWrite:true})
  f.replies[student]=assigned
  f.replies[rooms]=limit
  await assert.rejects(f.api.createRoom(target),{retryable:true,beforeWrite:true})
  f.replies[rooms]=[category]
  f.replies['POST '+rooms]=limit
  await assert.rejects(f.api.createRoom(target),{retryable:true,beforeWrite:true})
  f.replies['POST '+rooms]=()=>{throw new Error('timeout')}
  await assert.rejects(f.api.createRoom(target),{retryable:false,beforeWrite:false})
})

test('이미 가입한 계정·읽기 전용이 아닌 입장 채널·다른 서버에는 초대를 만들지 않는다',async()=>{
  const f=fixture()
  await assert.rejects(f.issue(),{code:'identity'})
  f.replies[student]=unknown
  for (const change of [{guild_id:id(17)},{permission_overwrites:[]},{type:2}]) {
    f.replies[entry]={...lobby,...change}
    await assert.rejects(f.issue(),{code:'settings'})
  }
  assert.deepEqual(f.writes(),[])
})

const entryRule=(id:string,type:0|1,allow='0',deny='0')=>({id,type,allow,deny})
function entryFixture() {
  const f=fixture()
  f.botRole.permissions='268504081'
  f.replies[student]=unknown
  const setRules=(...rules:ReturnType<typeof entryRule>[])=>{
    f.replies[entry]={...lobby,permission_overwrites:[...lobby.permission_overwrites,...rules]}
  }
  return {...f,setRules,inspect:()=>f.api.inspectServer([cfg.categoryId])}
}

test('서버 권한이 충분해도 입장 채널에서 초대·보기·채널 관리 중 하나가 차단되면 사전 점검과 발급을 모두 중단한다',async()=>{
  for (const deny of ['1','1024','16']) {
    const f=entryFixture()
    f.setRules(entryRule(f.botRole.id,0,'1'),entryRule(cfg.botId,1,'0',deny))
    await assert.rejects(f.inspect(),{code:'auth'})
    await assert.rejects(f.issue(),{code:'auth'})
    assert.deepEqual(f.writes(),[])
  }
  const f=entryFixture()
  f.setRules(entryRule(id(18),0,'1'),entryRule(target.userId,1,'1'))
  await assert.rejects(f.inspect(),{code:'auth'})
  await assert.rejects(f.issue(),{code:'auth'})
  assert.deepEqual(f.writes(),[])
})

test('입장 채널의 봇 역할 허용을 모두 합산한 뒤 봇 본인 덮어쓰기를 마지막에 적용한다',async()=>{
  for (const reverse of [true,false]) {
    const f=entryFixture()
    const other=id(18)
    f.info.roles.push({id:other,position:1,managed:false,permissions:'0'})
    f.replies[guild+'/members/'+cfg.botId]={user:{id:cfg.botId,bot:true},roles:[other,f.botRole.id]}
    const rules=[entryRule(other,0,'1'),entryRule(f.botRole.id,0,'0','17')]
    f.setRules(entryRule(cfg.botId,1,'16'),...(reverse?rules.reverse():rules))
    await f.inspect()
    assert.deepEqual(f.writes(),[])
    assert.equal((await f.issue()).code,f.invite.code)
    assert.equal(f.writes().length,1)
  }
})

test('사전 점검과 회원 조회 뒤에 봇 역할이 회수되면 초대 직전에 다시 검사한다',async()=>{
  const f=entryFixture()
  const other=id(18)
  f.info.roles.push({id:other,position:1,managed:false,permissions:'0'})
  const botMember={user:{id:cfg.botId,bot:true},roles:[f.botRole.id,other]}
  f.replies[guild+'/members/'+cfg.botId]=botMember
  f.setRules(entryRule(other,0,'1'))
  await f.inspect()
  assert.equal(await f.member(),'absent')
  botMember.roles.pop()
  await assert.rejects(f.issue(),{code:'auth'})
  assert.deepEqual(f.writes(),[])
})

test('관리자 봇도 입장 채널의 기본 역할 읽기·기록 허용과 전송·초대 금지를 우회할 수 없다',async()=>{
  const f=entryFixture()
  f.botRole.permissions='8'
  f.setRules(entryRule(cfg.botId,1,'0','1041'))
  await f.inspect()
  for (const deny of ['1','2048','3073','67585']) {
    f.replies[entry]={...lobby,permission_overwrites:[entryRule(cfg.guildId,0,'0',deny)]}
    await assert.rejects(f.inspect(),{code:'settings'})
    await assert.rejects(f.issue(),{code:'settings'})
  }
  assert.deepEqual(f.writes(),[])
})

test('기본 역할이 입장 채널에서 스레드를 만들거나 메시지를 쓸 수 있으면 초대가 중단된다',async()=>{
  for (const index of [35,36,38]) {
    const f=entryFixture()
    const threadPermission=BigInt(1)<<BigInt(index)
    f.botRole.permissions='8'
    f.info.roles[0].permissions=String(BigInt(68609)|threadPermission)
    await assert.rejects(f.inspect(),{code:'settings'})
    await assert.rejects(f.issue(),{code:'settings'})
    assert.deepEqual(f.writes(),[])
    f.replies[entry]={...lobby,permission_overwrites:[
      entryRule(cfg.guildId,0,'66560',String(BigInt(2049)|threadPermission)),
    ]}
    await f.inspect()
    assert.equal((await f.issue()).code,f.invite.code)
  }
})

test('초대 대상 또는 만료 검증 실패에는 공개 링크를 대체 발급하지 않는다',async()=>{
  for (const csv of ['', 'user_id\n'+id(19), 'user_id\n'+target.userId+'\n'+id(9), JSON.stringify([target.userId])]) {
    const f=fixture()
    f.replies[student]=unknown
    f.replies[targets]=()=>new Response(csv)
    await assert.rejects(f.issue(),{code:'invite'})
    assert.equal(f.writes().length,1)
  }
  for (const change of [{guild:{id:id(17)}},{channel:{id:id(19)}},{max_uses:0},{max_age:0},{roles:[{}]},
    {expires_at:new Date(0).toISOString()},{expires_at:new Date(Date.now()+950000).toISOString()},{code:'../bad'}]) {
    const f=fixture()
    f.replies[student]=unknown
    f.replies[postInvite]={...f.invite,...change}
    await assert.rejects(f.issue(),{code:'invite'})
    assert.equal(f.writes().length,1)
  }
})

test('CSV 부분 응답은 첫 줄의 대상 계정이 맞아도 완전한 초대 명단으로 인정하지 않는다',async()=>{
  const f=fixture()
  f.replies[student]=unknown
  f.replies[targets]=()=>new Response('user_id\n'+target.userId+'\n',{status:206})
  await assert.rejects(f.issue(),{code:'invite'})
  assert.equal(f.writes().length,1)
})

const extra={...category,id:id(35),name:'예비'}
const categoryIds=[category.id,extra.id]
const children=(n:number,parent=category.id,start=100)=>Array.from({length:n},(_,i)=>({
  id:id(start+i),guild_id:cfg.guildId,type:i%2?0:2,name:'기존-'+i,parent_id:parent,
}))

test('조회만으로 서버 여유 공간과 카테고리별 잔여 수를 확인하고 51번째 방만 예비로 넘긴다',async()=>{
  const f=fixture()
  f.replies[rooms]=[category,extra,...children(49)]
  assert.deepEqual(await f.api.inspectServer(categoryIds),{serverRemaining:449,categories:[
    {categoryId:category.id,remaining:1},{categoryId:extra.id,remaining:50},
  ]})
  assert.equal(await f.api.planRoom(target,categoryIds),category.id)
  f.replies[rooms]=[category,extra,...children(50)]
  assert.equal(await f.api.planRoom(target,categoryIds),extra.id)
  await assert.rejects(f.api.planRoom(target,[category.id]),{code:'room',retryable:true})
  f.replies[rooms]=[category,extra,...children(50),...children(50,extra.id,200)]
  await assert.rejects(f.api.planRoom(target,categoryIds),{code:'room',retryable:true})
  assert.deepEqual(f.writes(),[])
})

test('서버 전체가 찼거나 카테고리가 잘못되면 방을 만들지 않고, 배정 후 빈 자리도 다시 확인한다',async()=>{
  const f=fixture()
  f.replies[student]=assigned
  f.replies[rooms]=[category,extra,...children(498,id(38))]
  assert.equal((await f.api.inspectServer(categoryIds)).serverRemaining,0)
  await assert.rejects(f.api.planRoom(target,categoryIds),{code:'room',retryable:true})
  await assert.rejects(f.api.createRoom(target),{code:'room',beforeWrite:true})
  for (const invalid of [[category],[category,category,extra],[category,{...extra,type:0}],
    [category,{...extra,guild_id:id(36)}]]) {
    f.replies[rooms]=invalid
    await assert.rejects(f.api.inspectServer(categoryIds),{code:'room'})
    await assert.rejects(f.api.planRoom(target,categoryIds),{code:'room'})
  }
  f.replies[rooms]=[category,extra,...children(49)]
  assert.equal(await f.api.planRoom(target,categoryIds),category.id)
  f.replies[rooms]=[category,extra,...children(50)]
  await assert.rejects(f.api.createRoom(target),{code:'room',beforeWrite:true,retryable:true})
  assert.deepEqual(f.writes(),[])
})

test('기존 방은 빈 자리보다 우선하며 허용하지 않은 카테고리나 권한이 다른 방은 사용하지 않는다',async()=>{
  const f=fixture()
  f.replies[student]=assigned
  const original={...room,parent_id:extra.id}
  f.replies[rooms]=[category,extra,original,...children(49,extra.id)]
  assert.equal(await f.api.planRoom(target,categoryIds),extra.id)
  await assert.rejects(f.api.planRoom(target,[category.id]),{code:'room'})
  f.replies[rooms]=[category,extra,original,room]
  await assert.rejects(f.api.planRoom(target,categoryIds),{code:'room'})
  f.replies[rooms]=[category,extra,{...original,permission_overwrites:[]}]
  await assert.rejects(f.api.planRoom(target,categoryIds),{code:'room'})
  assert.deepEqual(f.writes(),[])
})

test('서버 사전 점검은 잘못된 입장 채널이나 부여할 수 없는 반 역할을 쓰기 없이 감지한다',async()=>{
  const f=fixture()
  f.replies[entry]={...lobby,permission_overwrites:[]}
  await assert.rejects(f.api.inspectServer([category.id]),{code:'settings'})
  f.replies[entry]=lobby
  f.classRole.position=6
  await assert.rejects(f.api.inspectServer([category.id]),{code:'role'})
  assert.deepEqual(f.writes(),[])
})

test('개인방은 최초 생성 시부터 학생 한 명과 코치·어센더 역할에만 읽고 쓰기를 허용한다',async()=>{
  const f=fixture()
  f.replies[student]=assigned
  assert.equal(await f.api.findRoom(target),null)
  assert.equal(await f.api.createRoom(target),room.id)
  assert.deepEqual(f.writes(),[{key:'POST '+rooms,body:{type:0,parent_id:cfg.categoryId,
    topic:target.marker,name:target.name,permission_overwrites:room.permission_overwrites}}])
  f.replies[rooms]=[category,{...room,name:'변경된 이름'}]
  assert.equal(await f.api.findRoom(target),room.id)
  assert.equal(await f.api.createRoom(target),room.id)
  assert.equal(await f.api.verifyRoom(target,room.id),true)
  assert.equal(f.writes().length,1)
})

test('기본 역할에 허용된 초대·전체 멘션·공개 및 비공개 스레드 생성은 개인방 학생 본인에게만 금지한다',async()=>{
  const f=fixture()
  const restricted=[0,17,35,36].reduce((bits,index)=>bits|(BigInt(1)<<BigInt(index)),BigInt(0))
  f.info.roles[0].permissions=String(BigInt(68608)|restricted)
  f.replies[student]=assigned
  await f.api.createRoom(target)
  const body=f.writes()[0].body as {permission_overwrites:typeof room.permission_overwrites}
  const studentRule=body.permission_overwrites.find(o=>o.id===target.userId)
  assert.deepEqual(studentRule,{type:1,id:target.userId,allow:'68608',deny:String(restricted)})
  for (const roleId of [cfg.coachRoleId,cfg.ascenderRoleId]) {
    assert.deepEqual(body.permission_overwrites.find(o=>o.id===roleId),{id:roleId,type:0,allow:'68608',deny:'0'})
  }
})

test('이전 학생 권한의 방은 이어하기에 허용하지 않고 자동 변경하거나 새로 만들지 않는다',async()=>{
  const f=fixture()
  f.replies[student]=assigned
  const legacy={...room,permission_overwrites:room.permission_overwrites.map(o=>o.type===1?{...o,deny:'0'}:o)}
  f.replies[rooms]=[category,legacy]
  f.replies['/channels/'+room.id]=legacy
  assert.equal(await f.api.verifyRoom(target,room.id),false)
  await assert.rejects(f.api.planRoom(target,[category.id]),{code:'room'})
  await assert.rejects(f.api.findRoom(target),{code:'room'})
  await assert.rejects(f.api.createRoom(target),{code:'room'})
  assert.deepEqual(f.writes(),[])
})

test('직전의 반 역할 확인은 읽기 전용 방 검사에만 재사용하고 방 생성 전에 다시 조회한다',async()=>{
  const f=fixture()
  f.replies[student]=assigned
  assert.equal(await f.member(),'assigned')
  assert.equal(await f.api.findRoom(target),null)
  assert.equal(f.calls.filter(c=>c.key===student).length,1)
  f.replies[student]=member
  await assert.rejects(f.api.createRoom(target),{code:'room'})
  assert.equal(f.calls.filter(c=>c.key===student).length,2)
  assert.deepEqual(f.writes(),[])
})

test('관리자가 아닌 봇은 해당 봇의 Discord 관리 역할로만 추가된다',async()=>{
  const f=fixture()
  f.botRole.permissions='268504081'
  f.replies[student]=assigned
  const acl=[...room.permission_overwrites,{id:f.botRole.id,type:0,allow:'68608',deny:'0'}]
  f.replies['POST '+rooms]={...room,permission_overwrites:acl}
  assert.equal(await f.api.createRoom(target),room.id)
  const body=f.writes()[0].body as {permission_overwrites:typeof acl}
  assert.deepEqual(body.permission_overwrites.filter(o=>o.type===1).map(o=>o.id),[target.userId])
  assert.deepEqual(body.permission_overwrites.filter(o=>o.id===f.botRole.id),acl.slice(-1))
})

test('다른 방·추가 접근자·모호한 방·원래 권한 누락은 재생성 없이 보류한다',async()=>{
  const f=fixture()
  f.replies[student]=assigned
  const acl=room.permission_overwrites
  for (const change of [{parent_id:id(17)},{topic:'다른 등록'},{guild_id:id(16)},{type:2},
    {permission_overwrites:acl.slice(1)},{permission_overwrites:acl.slice(0,-1)},
    {permission_overwrites:[...acl,{...acl[1],id:target.roleId}]},
    {permission_overwrites:[...acl,{...acl[3],id:cfg.protectedUserIds[0]}]}]) {
    f.replies[rooms]=[category,{...room,...change}]
    f.replies['/channels/'+room.id]={...room,...change}
    await assert.rejects(f.api.createRoom(target),{code:'room'})
    assert.equal(await f.api.verifyRoom(target,room.id),false)
  }
  f.replies[rooms]=[category,room,{...room,id:id(18)}]
  await assert.rejects(f.api.findRoom(target),{code:'room'})
  f.replies['/channels/'+room.id]=()=>Response.json({code:10003},{status:404})
  await assert.rejects(f.api.verifyRoom(target,room.id),{code:'room'})
  assert.deepEqual(f.writes(),[])
})

test('통신 오류와 Discord 응답의 인증·초대 정보는 외부로 전달하지 않는다',async()=>{
  const f=fixture()
  f.replies[student]=unknown
  f.replies[targets]=()=>{throw new Error('test-only abc_27')}
  await assert.rejects(f.issue(),(error:Error)=>error instanceof DiscordProviderError &&
    error.code==='network' && !/test-only|abc_27/.test(String(error.stack)+JSON.stringify(error)))
  f.replies[student]=assigned
  f.replies['POST '+rooms]=()=>new Response('test-only abc_27',{status:502})
  await assert.rejects(f.api.createRoom(target),{message:'network',retryable:false})
  assert.equal(f.writes().length,2)
})

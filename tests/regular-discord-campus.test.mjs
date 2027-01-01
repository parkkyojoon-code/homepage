import test from 'node:test'
import assert from 'node:assert/strict'
import {discordClassKey,discordSettings,roomCategories} from '../.regular-build/lib/regular/discord-worker.js'

const id=n=>'1000000000000000'+String(n).padStart(2,'0')
const base={
  guildId:id(1),botId:id(2),entryChannelId:id(3),coachRoleId:id(4),ascenderRoleId:id(5),
  protectedUserIds:[id(6)],categoryId:id(20),fallbackCategoryIds:[id(21),id(22)],
  classes:{
    online:{label:'온라인',roleId:id(10),categoryId:id(20),fallbackCategoryIds:[id(21),id(22)]},
    daechi:{match:'campus',label:'대치',roleId:id(11),categoryId:id(31)},
    songdo:{match:'campus',label:'송도',roleId:id(12),categoryId:id(32)},
    busan:{match:'campus',label:'부산',roleId:id(13),categoryId:id(33)},
    ilsan:{match:'campus',label:'일산',roleId:id(14),categoryId:id(34)},
  },
}

test('온라인은 지정한 3곳만 순서대로 사용하고 현강 4개 캠퍼스는 각각 전용 카테고리만 사용한다',()=>{
  for(const cfg of [discordSettings(base),discordSettings({...base,categoryId:id(40),fallbackCategoryIds:[id(41)]})]) {
    assert.deepEqual(roomCategories(cfg,cfg.classes.online),[id(20),id(21),id(22)])
    for(const [key,campus,n] of [['daechi','대치',31],['songdo','송도',32],['busan','부산',33],['ilsan','일산',34]]) {
      const section={mode:'offline',enabled:true,classId:'class-'+key,campus,schedule:'미정 · 미정'}
      const resolved=discordClassKey(cfg,section,section.classId,campus+' · '+section.schedule)
      assert.equal(resolved,key)
      assert.deepEqual(roomCategories(cfg,cfg.classes[resolved]),[id(n)])
    }
  }
})

test('공용 예비 목록이 있어도 온라인 예비가 비어 있으면 주 카테고리만 쓰고 같은 캠퍼스의 두 시간대는 한 곳에 배정한다',()=>{
  const input=structuredClone(base)
  delete input.classes.online.fallbackCategoryIds
  const cfg=discordSettings(input)
  assert.deepEqual(roomCategories(cfg,cfg.classes.online),[id(20)])
  for(const [classId,schedule] of [['ilsan-sat','토요일'],['ilsan-sun','일요일']]) {
    const section={mode:'offline',enabled:true,classId,campus:'일산',schedule}
    const key=discordClassKey(cfg,section,classId,'일산 · '+schedule)
    assert.equal(key,'ilsan')
    assert.deepEqual(roomCategories(cfg,cfg.classes[key]),[id(34)])
  }
})

test('캠퍼스별 설정에서 한 반이라도 주 카테고리가 빠지면 공용 설정으로 대체하지 않는다',()=>{
  for(const key of Object.keys(base.classes)) {
    const cfg=structuredClone(base)
    delete cfg.classes[key].categoryId
    assert.throws(()=>discordSettings(cfg),{code:'settings'},key)
  }
  const mixed=structuredClone(base)
  mixed.classes.sat={label:'토요일',roleId:id(15)}
  assert.throws(()=>discordSettings(mixed),{code:'settings'})
})

test('반별 주·예비 카테고리는 다른 반의 주·예비 및 같은 반 내에서 중복될 수 없다',()=>{
  const cfg=structuredClone(base)
  cfg.classes.daechi.fallbackCategoryIds=[id(35),id(36)]
  const valid=discordSettings(cfg)
  assert.deepEqual(roomCategories(valid,valid.classes.daechi),[id(31),id(35),id(36)])
  for(const patch of [
    {categoryId:id(31)}, {categoryId:id(36)}, {categoryId:id(21)},
    {fallbackCategoryIds:[id(37),id(31)]}, {fallbackCategoryIds:[id(36)]},
    {fallbackCategoryIds:[id(22)]}, {fallbackCategoryIds:[id(32)]}, {fallbackCategoryIds:[id(37),id(37)]},
  ]) {
    const other=structuredClone(cfg)
    Object.assign(other.classes.songdo,patch)
    assert.throws(()=>discordSettings(other),{code:'settings'},JSON.stringify(patch))
  }
})

test('새 캠퍼스는 기존 반에 배정되지 않으며 전용 카테고리를 명시한 뒤에만 연결된다',()=>{
  const section={mode:'offline',enabled:true,classId:'new-class',campus:'신규관',schedule:'주말'}
  const resolve=cfg=>discordClassKey(cfg,section,section.classId,'신규관 · 주말')
  assert.equal(resolve(discordSettings(base)),null)
  const cfg=structuredClone(base)
  cfg.classes.future={match:'campus',label:'신규관',roleId:id(15)}
  assert.throws(()=>discordSettings(cfg),{code:'settings'})
  cfg.classes.future.categoryId=id(34)
  assert.throws(()=>discordSettings(cfg),{code:'settings'})
  cfg.classes.future.categoryId=id(35)
  const valid=discordSettings(cfg)
  assert.equal(resolve(valid),'future')
  assert.deepEqual(roomCategories(valid,valid.classes.future),[id(35)])
})

test('캠퍼스 매칭을 쓰지 않는 기존 반은 공용 카테고리와 예비 설정을 그대로 사용할 수 있다',()=>{
  const cfg=discordSettings({...base,classes:{
    online:{label:'온라인',roleId:id(10)},
    sat:{label:'기존관 · 토요일',roleId:id(11)},
    sun:{label:'기존관 · 일요일',roleId:id(12),categoryId:id(31)},
  }})
  assert.deepEqual(roomCategories(cfg,cfg.classes.online),[id(20),id(21),id(22)])
  assert.deepEqual(roomCategories(cfg,cfg.classes.sat),[id(20),id(21),id(22)])
  assert.deepEqual(roomCategories(cfg,cfg.classes.sun),[id(31)])
})

// Run after next build. All writes are intercepted within a local browser context.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'

if (process.argv.slice(2).join(' ') !== '--local-only') throw Error('Explicit --local-only required')
const root = fileURLToPath(new URL('../',import.meta.url))
const require = createRequire(import.meta.url)
const { chromium } = require('../workers/daechion/browser/node_modules/playwright')
const listener = createServer()
listener.listen(0,'127.0.0.1')
await once(listener, 'listening')
const port = listener.address().port
await new Promise(resolve => listener.close(resolve))
const origin = 'http://127.0.0.1:' + port
const secret = randomUUID()
const child = spawn(process.execPath,[require.resolve('next/dist/bin/next'),'start','--hostname','127.0.0.1','--port',String(port)],{
  cwd:root, windowsHide:true, stdio:'ignore',
  env:{...process.env,NODE_ENV:'production',NEXT_TELEMETRY_DISABLED:'1',ADMIN_SECRET:secret,
    REGULAR27_ADMIN_ENABLED:'true',REGULAR27_ORIGIN:origin,REGULAR27_INTAKE_ENABLED:'false',REGULAR27_PUBLIC_ENABLED:'false',
    DAECHION_DATABASE_URL:'',DAECHION_API_KEY:'',LECTURES_DATABASE_URL:'',GOOGLE_SERVICE_ACCOUNT_JSON:'',PAYSSAM_API_KEY:'',SOLAPI_API_KEY:''},
})
const original = 'operon-2027'
const records = new Map([[original, {
  published:false,version:randomUUID(),settings:{
    onlineTuition:400000,offlineTuition:800000,textbookFee:39000,lectureId:'10',lessonId:'12',
    classes:[{classId:'onsite',campus:'대치',schedule:'미정'}],offlineLectureIds:['10'],
  },
}]])
const originalCopy = structuredClone(records.get(original))
const lectures = [{id:'10',name:'정규반 검수',opened:true,lessons:[{id:'12',name:'첫 차시'}]}]
const requests = []
const errors = []
const alerts = {version:randomUUID(),registrationPhone:'',errorPhone:'',registrationReady:true,
  errorReady:false,workerStatus:'active',reviewCount:0,verificationReady:true,registrationVerified:false,errorVerified:false}
const alertChanges = []
const directHold={id:randomUUID(),binding:'a'.repeat(64),studentKey:'R27-999',classLabel:'검수 · 온라인',
  source:'onsite',message:'자동 등록 대기',action:'pause',lastAction:null,holds:[]}
const actions=[]
let browser
try {
  let ready = false
  for(let i=0;i<100;i++){
    if(child.exitCode !== null) throw Error('LOCAL_SERVER_STOPPED')
    try {
      const res=await fetch(origin+'/admin/classes',{signal:AbortSignal.timeout(250)})
      if(res.ok){await res.arrayBuffer();ready=true;break}
    } catch {}
    await new Promise(resolve=>setTimeout(resolve,100))
  }
  assert.ok(ready)
  browser=await chromium.launch({headless:true,channel:'chrome'})
  const context=await browser.newContext({serviceWorkers:'block'})
  await context.addCookies([{name:'admin_session',value:secret,url:origin}])
  await context.route('**/*',async route=>{
    const req=route.request(), url=new URL(req.url())
    if(url.origin!==origin)return route.abort()
    const path=url.pathname
    if(!path.startsWith('/api/'))return req.method()==='GET'?route.continue():route.abort()
    const json=(data,status=200)=>route.fulfill({status,json:data})
    if(path==='/api/admin/regular')return json({classes:[],registrations:[],billing:[]})
    if(path==='/api/admin/regular/deliveries')return json({healthy:true,issues:[],lastSeen:new Date().toISOString()})
    if(path==='/api/admin/regular/lms-safeguards'){
      if(req.method()==='POST'){
        const {id,binding,action,lastAction}=directHold
        assert.deepEqual(req.postDataJSON(),{id,binding,lastAction,action,checkedBy:'검수',confirmed:true})
        actions.push(action)
        directHold.action=action==='pause'?'resume':'pause'
        directHold.lastAction=randomUUID()
        return json({ok:true})
      }
      return json([directHold])
    }
    if(path==='/api/admin/regular/alerts'){
      if(req.method()==='POST'){
        const {version,kind,code}=req.postDataJSON()
        assert.equal(version,alerts.version)
        if(code){
          if(code!=='123456')return json({error:'인증번호가 일치하지 않습니다.'},400)
          alerts[kind+'Verified']=true
        }
        return json({ok:true})
      }
      if(req.method()==='PUT'){
        const draft=req.postDataJSON()
        if(draft.version!==alerts.version)return json({error:'설정을 다시 확인해 주세요.'},409)
        alertChanges.push(draft)
        Object.assign(alerts,draft,{version:randomUUID()})
      }
      return json(alerts)
    }
    const id=url.searchParams.get('productId')??original
    if(req.method()!=='GET')requests.push({path,id,method:req.method()})
    if(path==='/api/admin/classes' && req.method()==='GET')
      return route.fulfill({json:[],headers:{'X-Regular27-Admin':'true'}})
    if(path==='/api/admin/regular/products'){
      return json({products:[...records.entries()].map(([productId,item])=>({
        productId,version:item.version,published:item.published,...item.settings,
        details:item.settings.details??{name:'수리논술 오페론',image:'/images/suri.jpg'},
      }))})
    }
    if(path==='/api/admin/regular/operon/lectures')return json({lectures})
    if(path==='/api/admin/regular/products/image' && req.method()==='POST'){
      assert.match(req.headers()['content-type'],/^multipart\/form-data/)
      assert.ok(req.postDataBuffer().includes('name="image"'))
      return json({image:'/api/images/'+id+'-'+randomUUID()+'.png'})
    }
    if(path.startsWith('/api/images/'))return route.fulfill({body:pixel,contentType:'image/png'})
    if(path!=='/api/admin/regular/operon')return json({},404)
    const current=records.get(id)??{settings:null,version:null,published:false}
    const flags={publicEnabled:true,intakeEnabled:true}
    if(req.method()==='GET')return json({...current,...flags})
    const body=req.postDataJSON()
    if(body.version!==current.version)return json({error:'버전 충돌'},409)
    if(req.method()==='POST')return json({version:current.version,rooms:[{label:'온라인',remaining:1}]})
    if(req.method()==='PUT'||req.method()==='PATCH'){
      const next={settings:body.settings??current.settings,published:body.published??false,version:randomUUID()}
      records.set(id,next)
      return json({...next,...flags})
    }
    return json({},405)
  })
  const pixel=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64')
  const page=await context.newPage()
  page.setDefaultTimeout(10000)
  page.on('pageerror',err=>errors.push(err.message))
  const button=name=>page.getByRole('button',{name,exact:true})
  const input=name=>page.getByLabel(name,{exact:true})
  const list=()=>page.goto(origin+'/admin/classes')
  const title='주말 정규반'
  const card=page.getByRole('article').filter({hasText:title})
  const newCourse=async()=>{
    await button('+ 수업 추가').click()
    await page.getByRole('button',{name:/프로세스1 · 정규반/}).click()
    await page.getByRole('heading',{name:'새 정규반',exact:true}).waitFor()
    const id=new URL(page.url()).searchParams.get('productId')
    assert.match(id,/^p1-[0-9a-f-]{36}$/)
    return id
  }
  await list()
  await page.getByText('수리논술 오페론',{exact:true}).waitFor()
  await page.getByRole('article').filter({hasText:'수리논술 오페론'}).getByRole('link',{name:'수정'}).click()
  await input('수업명').waitFor()
  assert.equal(await input('수업명').inputValue(),'수리논술 오페론')
  assert.equal(await input('온라인 수강료').inputValue(),'400000')
  await list()
  const id=await newCourse()
  assert.equal(await input('수업명').inputValue(),'')
  await input('수업명').fill(title)
  await input('키워드').fill('심화, 논술')
  await input('수업 대표 이미지').setInputFiles({name:'card.png',mimeType:'image/png',buffer:pixel})
  await page.locator('header img[src^="/api/images/"]').waitFor()
  await input('온라인 수강료').fill('350000')
  await input('현강 공통 수강료').fill('650000')
  await input('필수 교재비').fill('15000')
  await page.getByRole('combobox',{name:/대치온 강의/}).selectOption('10')
  await input('캠퍼스 1').fill('일산')
  await input('반 이름 · 요일 · 시간 1').fill('토요일 A')
  await page.getByRole('checkbox',{name:/정규반 검수/}).check()
  await button('비공개로 저장').click()
  await button('디스코드 연결 점검').waitFor()
  assert.equal(records.get(id).published,false)
  assert.equal(records.get(id).settings.details.name,title)
  assert.deepEqual(records.get(id).settings.details.keywords,['심화','논술'])
  assert.equal(await page.getByRole('link',{name:/학생 화면 미리보기/}).getAttribute('href'),'/classes/'+id+'?preview=1')
  await button('디스코드 연결 점검').click()
  await page.getByText('개인관리방 여유 공간').waitFor()
  await list()
  await card.getByText('비공개',{exact:true}).waitFor()
  await card.getByText(/365,000원/).waitFor()
  await card.getByRole('link',{name:'공개하기'}).click()
  await button('공개 설정 확정').waitFor()
  assert.equal(records.get(id).published,false)
  await button('공개 설정 확정').click()
  await button('비공개로 전환').waitFor()
  assert.equal(records.get(id).published,true)
  await list()
  page.once('dialog',dialog=>dialog.accept())
  await card.getByRole('button',{name:'비공개로 전환'}).click()
  await card.getByText('비공개',{exact:true}).waitFor()
  assert.equal(records.get(id).published,false)
  await page.setViewportSize({width:375,height:812})
  const fits=()=>page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)
  assert.ok(await fits(),'mobile catalog overflow')
  assert.notEqual(await newCourse(),id)
  assert.ok(await fits(),'mobile editor overflow')
  await list()
  await button('+ 수업 추가').click()
  await page.getByRole('button',{name:/프로세스2 · 단과 수업/}).click()
  await input('수업명').waitFor()
  assert.ok(requests.every(r=>r.id===id))
  assert.deepEqual(requests.map(r=>r.method),['POST','PUT','POST','PUT','PATCH'])
  assert.deepEqual(records.get(original),originalCopy)
  await list()
  await page.getByRole('link',{name:'운영 알림톡 설정'}).click()
  const board=page.getByRole('region',{name:'대치온 처리 점검'})
  await board.locator('summary').click()
  for(const name of ['자동 등록 중지','수납 재확인 후 재개']){
    page.once('dialog',async dialog=>{
      assert.equal(dialog.type(),'prompt')
      page.once('dialog',confirm=>confirm.accept())
      await dialog.accept('검수')
    })
    await board.getByRole('button',{name,exact:true}).click()
  }
  await board.getByText('R27-999 수납을 재확인했습니다.').waitFor()
  assert.deepEqual(actions,['pause','resume'])
  assert.ok(await fits(),'mobile direct enrollment controls overflow')
  await board.locator('summary').click()
  const registrationPhone=input('신규 등록 완료 · 알림 받을 번호')
  const errorPhone=input('자동 처리 오류 · 알림 받을 번호')
  const apply=button('알림 설정 저장')
  await registrationPhone.fill('01000000001')
  await errorPhone.fill('01000000002')
  await apply.click()
  await page.getByText('등록 번호 인증 필요',{exact:true}).waitFor()
  for(const kind of ['신규 등록 완료','자동 처리 오류']){
    await button(kind+' 인증번호 받기').click()
    await input(kind+' 인증번호').fill('123456')
    await button(kind+' 번호 확인').click()
    await page.getByText('수신 번호 인증 완료',{exact:true}).first().waitFor()
  }
  await page.getByText('등록 켜짐',{exact:true}).waitFor()
  await page.getByText('오류 템플릿 대기',{exact:true}).waitFor()
  assert.ok(await fits(),'mobile alert settings overflow')
  await registrationPhone.fill('')
  await apply.click()
  await page.getByText('등록 꺼짐',{exact:true}).waitFor()
  assert.equal((await errorPhone.inputValue()).replaceAll('-',''),'01000000002')
  alerts.version=randomUUID()
  alerts.workerStatus='stale'
  alerts.reviewCount=1
  await errorPhone.fill('')
  await apply.click()
  await button('다시 불러오기').click()
  await page.getByText(/3분 넘게/).waitFor()
  await page.getByText(/운영 알림톡 1건/).waitFor()
  assert.ok(await apply.isDisabled())
  assert.equal(await errorPhone.inputValue(),'')
  await button('최신 설정으로 되돌리기').click()
  assert.equal((await errorPhone.inputValue()).replaceAll('-',''),'01000000002')
  assert.equal(alertChanges.length,2)
  assert.deepEqual(errors,[])
  console.log('정규반 수업 관리 검수 통과 · 원본 보존, 새 상품과 이미지, 공개와 비공개, 모바일, 단과 분리, 직접 등록 중지와 재개, 운영 알림 설정')
} finally {
  if(browser)await browser.close()
  if(child.exitCode===null){const stopped=once(child,'exit');child.kill();await stopped}
}

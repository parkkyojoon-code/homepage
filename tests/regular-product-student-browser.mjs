// Run after next build. Mock every API request and allow only local page and asset reads.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'

if (process.argv.slice(2).join(' ') !== '--local-only') throw Error('Explicit --local-only required')
const require = createRequire(import.meta.url)
const { chromium } = require('../workers/daechion/browser/node_modules/playwright')
const listener = createServer().listen(0, '127.0.0.1')
await once(listener, 'listening')
const port = listener.address().port
await new Promise(resolve => listener.close(resolve))
const origin = 'http://127.0.0.1:' + port
const child = spawn(process.execPath, [require.resolve('next/dist/bin/next'), 'start', '--hostname', '127.0.0.1', '--port', String(port)], {
  cwd:fileURLToPath(new URL('../', import.meta.url)), windowsHide:true, stdio:'ignore',
  env:{
    NODE_ENV:'production', NEXT_TELEMETRY_DISABLED:'1', REGULAR27_ORIGIN:origin, REGULAR27_INTAKE_ENABLED:'false',
    REGULAR27_PUBLIC_ENABLED:'false', DAECHION_DATABASE_URL:'', PAYSSAM_API_KEY:'', SOLAPI_API_KEY:'',
    GOOGLE_SERVICE_ACCOUNT_JSON:'', DAECHION_API_KEY:'', LECTURES_DATABASE_URL:'',
  },
})
const original = 'operon-2027', a = 'p1-' + randomUUID(), b = 'p1-' + randomUUID(), hidden = 'p1-' + randomUUID()
function product(productId, name, onlineTuition, offlineTuition, textbookFee) {
  return {productId, published:productId !== hidden, version:randomUUID(), onlineTuition, offlineTuition, textbookFee,
    details:{name, description:'', duration:'', keywords:[], image:'/images/suri.jpg'}}
}
const products = [
  product(original,'수리논술 오페론',400000,800000,39000), product(a,'주말 심화반',249900,610000,15000),
  product(b,'평일 기본반',320000,550000,20000), product(hidden,'비공개 정규반',330000,650000,10000),
]
const sections = [
  {classId:'online',mode:'online',label:'온라인'}, {classId:'onsite',mode:'offline',label:'대치 · 토요일'},
  {classId:'other',mode:'offline',label:'일산 · 일요일'},
]
const errors = [], posts = []
let browser
try {
  let ready = false
  for (let i=0;i<100;i++) {
    if (child.exitCode !== null) throw Error('LOCAL_SERVER_STOPPED')
    try {
      const res = await fetch(origin + '/classes', {signal:AbortSignal.timeout(500),redirect:'error'})
      if (res.ok) { await res.arrayBuffer(); ready = true; break }
    } catch {}
    await new Promise(resolve => setTimeout(resolve,100))
  }
  assert.ok(ready)
  browser = await chromium.launch({headless:true,channel:'chrome'})
  const context = await browser.newContext({serviceWorkers:'block'})
  await context.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url())
    if (url.origin !== origin) return route.abort()
    const path = url.pathname
    if (!path.startsWith('/api/')) return req.method() === 'GET' ? route.continue() : route.abort()
    const json = (data,status=200) => route.fulfill({status,json:data})
    if (path === '/api/classes') return route.fulfill({json:[],headers:{'X-Regular27-Public':'true'}})
    if (path === '/api/regular/products') return json({products})
    if (path !== '/api/regular/operon') {
      if (req.method() !== 'GET' || path.startsWith('/api/classes/')) errors.push('잘못된 요청 경로 ' + path)
      return json({},404)
    }
    const id = url.searchParams.get('productId') ?? original
    const item = products.find(p=>p.productId===id), preview = url.searchParams.get('preview')==='1'
    if (!item || (!preview && !item.published)) return json({error:'현재 공개된 정규 수업이 없습니다.'},404)
    const {version,details,onlineTuition,offlineTuition,textbookFee} = item
    if (req.method() === 'GET') return json({offer:{
      version,sections,preview,accepting:!preview,onlineTuition,offlineTuition,textbookFee,
      ...(id!==original && {details,productId:id}),
    }})
    const body = req.postDataJSON()
    posts.push({id,preview,body,key:req.headers()['idempotency-key']})
    if (body.action==='status') return json({status:'paid'})
    if (body.version!==version) return json({},409)
    if (body.action==='register' && !preview) return json({duplicate:false},201)
    const section = sections.find(s=>s.classId===body.classId)
    if (!section || body.action!=='quote') return json({},400)
    const tuition = section.mode==='online' ? onlineTuition : offlineTuition
    return json({quote:{snapshot:'a'.repeat(64), classLabel:section.label, mode:section.mode,
      tuition,textbookFee,total:tuition+textbookFee}})
  })
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  page.on('pageerror',e=>errors.push(e.message))
  const button = name => page.getByRole('button',{name,exact:true})
  const link = name => page.getByRole('link',{name,exact:true})
  const heading = name => page.getByRole('heading',{name,exact:true})
  const text = name => page.getByText(name,{exact:true})
  const amount = async name => text(name).waitFor()
  const select = mode => page.locator('input[name="mode"][value="'+mode+'"]').check()
  const toApplication = async (id,section,preview=false) => {
    const target = new URL(await link('수업 신청하기').getAttribute('href'),origin)
    assert.equal(target.pathname,'/apply/'+id)
    assert.equal(target.searchParams.get('section'),section)
    assert.equal(target.searchParams.get('preview'),preview?'1':null)
    await link('수업 신청하기').click()
    await page.waitForURL(target.href)
    await heading(products.find(p=>p.productId===id).details.name+' 신청').waitFor()
  }
  const review = async () => {
    await page.getByLabel('학생 이름',{exact:true}).fill('검수학생')
    await page.getByLabel('학생 본인 번호',{exact:true}).fill('01000000000')
    await page.getByRole('checkbox',{name:/첫 달 수강료/}).check()
    await page.getByRole('checkbox',{name:/개인정보 수집/}).check()
    await button('신청 내용 확인').click()
    await heading('신청 내용 확인').waitFor()
  }
  await page.goto(origin+'/classes')
  for (const item of products.slice(0,3)) await heading(item.details.name).waitFor()
  assert.equal(await heading(products[3].details.name).count(),0)
  await amount('온라인 264,900원')
  await amount('현강 570,000원')
  await heading('주말 심화반').locator('xpath=ancestor::div[.//button][1]').getByRole('button',{name:'수강 신청'}).click()
  await page.waitForURL(origin+'/classes/'+a)
  await heading('주말 심화반').waitFor()
  await select('online')
  await amount('264,900원')
  await select('offline')
  const campus = page.getByRole('combobox',{name:/캠퍼스/})
  await campus.selectOption('onsite')
  await campus.selectOption('other')
  await amount('625,000원')
  await toApplication(a,'other')
  assert.equal(await campus.inputValue(),'other')
  assert.equal(await link('개인정보 처리방침').first().getAttribute('href'),'/privacy')
  await review()
  await amount('625,000원')
  await heading('주말 심화반').waitFor()
  await button('신청 확정').click()
  await button('결제 상태 확인').click()
  await page.getByText(/첫 달 결제가 확인되었습니다/).waitFor()
  assert.deepEqual(posts.map(p=>[p.id,p.body.action]),[[a,'quote'],[a,'register'],[a,'status']])
  assert.equal(posts[0].body.classId,'other')
  assert.ok(posts[1].key)
  assert.equal(posts[1].key,posts[2].key)

  await page.setViewportSize({width:375,height:812})
  await page.goto(origin+'/classes/'+b+'?section=online&version='+products[1].version)
  await page.getByText(/수업 정보가 변경되었습니다/).waitFor()
  assert.equal(await link('수업 신청하기').count(),0)
  await select('online')
  await toApplication(b,'online')
  await amount('340,000원')
  assert.equal(await page.getByLabel('학생 이름',{exact:true}).inputValue(),'')
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'mobile enrollment overflow')
  await page.goto(origin+'/classes/'+original)
  await text('오페론 자체 교재 (필수)').waitFor()
  await select('online')
  await amount('439,000원')
  await toApplication(original,'online')
  await page.goto(origin+'/classes/'+hidden)
  await text('현재 공개된 정규 수업이 없습니다.').waitFor()
  await page.goto(origin+'/classes/'+hidden+'?preview=1')
  await select('online')
  await toApplication(hidden,'online',true)
  await review()
  assert.equal(await button('신청 확정').count(),0)
  assert.deepEqual(posts.slice(3).map(p=>[p.id,p.preview,p.body.action]),[[hidden,true,'quote']])
  await page.goto(origin+'/privacy')
  await page.getByText(/2027년 정규반 최초 신청 시/).waitFor()
  assert.deepEqual(errors,[])
  console.log('학생 화면 검수 통과 · 오페론, 신규 정규반 2개, 반·금액·영수증 구분, 모바일, 비공개 미리보기, 개인정보 안내')
} finally {
  if (browser) await browser.close()
  if (child.exitCode===null) { const stopped=once(child,'exit'); child.kill(); await stopped }
}

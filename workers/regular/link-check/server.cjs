/* eslint-disable @typescript-eslint/no-require-imports -- Disposable Railway service. */
'use strict'
const {createServer,request}=require('node:http')
const {randomBytes}=require('node:crypto')

// Strip dispatch credentials in the web process before loading application
// modules. The separate operator process retains its own environment.
function prepareWebEnvironment(env) {
  for (const key of Object.keys(env)) {
    if (/^(SOLAPI_|REGULAR27_(?:ALIMTALK|QA|DISCORD_BOT)_|PG|DATABASE_URL|DAECHION_|DISCORD_BOT)/i.test(key))
      delete env[key]
  }
  const {settings}=require('./config.cjs')
  Object.assign(env,settings(env))
}

// No admin, application, webhook or send endpoints. Compare raw paths before
// Next normalizes encoded separators, dot segments or unexpected hostnames.
function allowed(method,url) {
  const path=url.split('?')[0]
  if (method==='POST') return path==='/api/regular/discord' || path==='/api/regular/discord/reissue'
  if (method!=='GET' && method!=='HEAD') return false
  return url==='/d' || path==='/regular/discord' || path==='/api/regular/discord/callback' ||
    /^\/_next\/static\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.~-]+\.(?:js|css|woff2?)$/.test(path)
}

// Hit this process, never the previous deployment behind Railway's router.
// Verify the public origin without DNS or redirects.
function localRequest(host,port) {
  const endpoint='https://'+host+'/api/regular/discord'
  return (url,init)=>new Promise((resolve,reject)=>{
    if ((url!==endpoint && url!==endpoint+'/reissue') || init.method!=='POST') throw Error('LINK_CHECK_PATH')
    const req=request({host:'127.0.0.1',port,method:'POST',path:new URL(url).pathname,
      headers:{...init.headers,host,'x-forwarded-proto':'https'},
      signal:init.signal||AbortSignal.timeout(8000)},res=>{
      const parts=[]
      res.on('data',b=>parts.push(b))
      res.on('error',reject)
      res.on('end',()=>resolve(new Response(res.statusCode===204?null:Buffer.concat(parts),
        {status:res.statusCode,headers:res.headers})))
    })
    req.on('error',reject)
    req.end(init.body)
  })
}

async function checkWeb(env) {
  const {verifyWelcomeWeb}=require('../../../.regular-build/lib/regular/welcome-readiness.js')
  const {welcomeSettings}=require('../../../.regular-build/lib/regular/welcome.js')
  const {withAutomationClient}=require('../../../.regular-build/lib/daechion/database.js')
  const target=welcomeSettings({sheetId:env.REGULAR27_SHEET_ID,origin:env.REGULAR27_ORIGIN,
    notionUrl:env.REGULAR27_WELCOME_NOTION_URL})
  const web=localRequest(env.RAILWAY_PUBLIC_DOMAIN,Number(env.PORT||8080))
  await withAutomationClient(async db=>{
    await verifyWelcomeWeb(db,target,web)
    await verifyWelcomeWeb(db,target,web,true)
  })
}

// The token remains in the fragment, entirely outside HTTP requests and logs.
// An absent or malformed fragment deliberately triggers recovery, not session reuse.
function compactLink(res) {
  const nonce=randomBytes(18).toString('base64')
  res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'private, no-store',
    'Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff',
    'Content-Security-Policy':"default-src 'none'; base-uri 'none'; frame-ancestors 'none'; script-src 'nonce-"+nonce+"'"})
  res.end('<!doctype html><html lang="ko"><meta charset="utf-8"><title>디스코드 연결</title>'+
    '<noscript>연결하려면 자바스크립트를 허용해 주세요.</noscript><script nonce="'+nonce+'">'+
    'const hash=location.hash;location.replace("/regular/discord#link="+(/^#[A-Za-z0-9_-]{43}$/.test(hash)?hash.slice(1):""))'+
    '</script></html>')
}

async function listen() {
  const host=process.env.RAILWAY_PUBLIC_DOMAIN
  const port=Number(process.env.PORT||8080)
  const app=require('next')({dev:false,hostname:'0.0.0.0',port})
  await app.prepare()
  const handle=app.getRequestHandler()
  return createServer(async(req,res)=>{
    res.setHeader('X-Robots-Tag','noindex, nofollow')
    if (req.url==='/health' && req.method==='GET') return res.writeHead(200).end('ok')
    if (req.headers.host!==host || !allowed(req.method,req.url) || req.headers['next-action'])
      return res.writeHead(404).end()
    if (req.url==='/d') return compactLink(res)
    try { await handle(req,res) }
    catch {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    }
  }).listen(port,'0.0.0.0',()=>console.log('LINK_CHECK_WEB_READY'))
}
if (require.main===module) {
  async function start(){
    const paid=require('./paid.cjs')
    const mode=paid.mode(process.env)
    await paid.probe(process.env)
    if (mode==='probe') {
      createServer((req,res)=>res.writeHead(req.url==='/health'?200:503).end()).listen(Number(process.env.PORT||8080),'0.0.0.0')
      return
    }
    prepareWebEnvironment(process.env)
    delete process.env.REGULAR27_LINK_DB_PASSWORD
    const server=await listen()
    if (!server.listening) await require('node:events').once(server,'listening')
    if (process.env.REGULAR27_WELCOME_GUIDE_REVIEWED==='true') {
      await checkWeb(process.env)
      console.log('LINK_CHECK_WELCOME_REISSUE_READY')
    }
  }
  start().catch(()=>{console.error('LINK_CHECK_WEB_FAILED');process.exit(1)})
}
module.exports={allowed,prepareWebEnvironment,listen,localRequest}

/* eslint-disable @typescript-eslint/no-require-imports -- Disposable Railway service. */
'use strict'
const {createServer}=require('node:http')
const {settings}=require('./config.cjs')

// No admin, application, webhook or send endpoints. Compare raw paths before
// Next normalizes encoded separators, dot segments or unexpected hostnames.
function allowed(method,url) {
  const path=url.split('?')[0]
  if (method==='POST') return path==='/api/regular/discord' || path==='/api/regular/discord/reissue'
  if (method!=='GET' && method!=='HEAD') return false
  return path==='/regular/discord' || path==='/api/regular/discord/callback' ||
    /^\/_next\/static\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.~-]+\.(?:js|css|woff2?)$/.test(path)
}

async function start() {
  const host=process.env.RAILWAY_PUBLIC_DOMAIN
  const port=Number(process.env.PORT||8080)
  for (const key of Object.keys(process.env))
    if (/^(SOLAPI_|REGULAR27_QA_|PG|DATABASE_URL|DAECHION_|DISCORD_BOT)/.test(key)) delete process.env[key]
  Object.assign(process.env,settings(process.env))
  const app=require('next')({dev:false,hostname:'0.0.0.0',port})
  await app.prepare()
  const handle=app.getRequestHandler()
  createServer(async(req,res)=>{
    res.setHeader('X-Robots-Tag','noindex, nofollow')
    if (req.url==='/health' && req.method==='GET') return res.writeHead(200).end('ok')
    if (req.headers.host!==host || !allowed(req.method,req.url) || req.headers['next-action'])
      return res.writeHead(404).end()
    try { await handle(req,res) }
    catch {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    }
  }).listen(port,'0.0.0.0',()=>console.log('LINK_CHECK_WEB_READY'))
}
if (require.main===module) start().catch(()=>{console.error('LINK_CHECK_WEB_FAILED');process.exitCode=1})
module.exports={allowed}

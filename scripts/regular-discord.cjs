/* eslint-disable @typescript-eslint/no-require-imports -- Dedicated Node entrypoint. */
const { setTimeout: sleep }=require('node:timers/promises')
const { once: waitFor }=require('node:events')
const { createServer }=require('node:http')
const { z }=require('zod')
const { withAutomationClient }=require('../.regular-build/lib/daechion/database.js')
const { botSettings,discordClassKey,discordSettings,roomCategories,runNextDiscord }=require('../.regular-build/lib/regular/discord-worker.js')
const { discordBot }=require('../.regular-build/lib/regular/discord-rest.js')
const { requireRoster }=require('../.regular-build/lib/regular/discord-store.js')
const { parseOffer }=require('../.regular-build/lib/regular/policy.js')
const { isRegularProductId,operonId }=require('../.regular-build/lib/regular/public.js')

function argumentsFor(args,env) {
  const [command,dbName,studentKey,registrationId,discordId]=args
  if (command==='inspect' && args.length===1) return {command}
  if (!['check','preflight','readiness','serve-check','one','worker'].includes(command) || args.length!==(command==='one'?5:2) ||
      !dbName || dbName!==env.REGULAR27_DATABASE_NAME || !env.REGULAR27_SHEET_ID)
    throw Error('INVALID_COMMAND')
  if (['one','worker'].includes(command) && env.REGULAR27_DISCORD_BOT_ENABLED!=='true') throw Error('BOT_DISABLED')
  const from=env.REGULAR27_DISCORD_FROM
  if (command==='worker' && (env.REGULAR27_DISCORD_LOOP_ENABLED!=='true' ||
      !z.iso.datetime({offset:true}).safeParse(from).success)) throw Error('LOOP_DISABLED')
  if (command==='one' && (!/^R27-\d{3,10}$/.test(studentKey) || !z.uuidv4().safeParse(registrationId).success ||
      !/^[1-9]\d{16,19}$/.test(discordId))) throw Error('INVALID_COMMAND')
  const serve=env.REGULAR27_DISCORD_READINESS_ENABLED==='true' && ['serve-check','worker'].includes(command)
  if ((command==='serve-check'&&!serve) || (serve&&env.RAILWAY_PUBLIC_DOMAIN)) throw Error('READINESS_DISABLED')
  return {command,dbName,serve,scope:command==='one'?{registrationId,studentKey,discordId}:{from}}
}

const inventory=z.object({
  serverRemaining:z.int().min(0).max(500),
  categories:z.array(z.object({categoryId:z.string(),remaining:z.int().min(0).max(50)})).max(50),
})

// Count shared capacity once, even if several classes use the same pool.
async function inspectPools(config,make,targets) {
  const pools=targets.map(({key})=>roomCategories(config,config.classes[key]))
  const ids=[...new Set(pools.flat())]
  const {serverRemaining,categories}=inventory.parse(await make(botSettings(config)).inspectServer(ids))
  const free=new Map(categories.map(c=>[c.categoryId,c.remaining]))
  if (categories.length!==ids.length || ids.some(id=>!free.has(id))) throw Error('INVALID_INVENTORY')
  const remaining=pool=>Math.min(serverRemaining,pool.reduce((n,id)=>n+free.get(id),0))
  const classes=targets.map(({classId},i)=>({classId,remaining:remaining(pools[i])}))
  return {serverRemaining,remaining:remaining(ids),classes,hasSpace:classes.every(c=>c.remaining>0)}
}

function targetsFor(config,offer) {
  return (offer?.sections ?? []).filter(c=>c.enabled).map(c=>{
    const label=(c.productName?c.productName+' · ':'')+(c.mode==='online'?'온라인':c.campus+' · '+c.schedule)
    return {classId:c.classId,label,key:discordClassKey(config,c,c.classId,label)}
  })
}

// Strip every extra field, including Discord role/channel IDs, at the HTTP boundary.
const version=z.uuidv4()
const reportSchema=z.object({
  revision:version,
  classes:z.array(z.object({
    classId:z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),remaining:z.int().min(0).max(500).nullable(),
  })).min(1).max(41),
}).refine(r=>new Set(r.classes.map(c=>c.classId)).size===r.classes.length)

function createReadinessServer(check) {
  // Never queue arbitrary revisions or cache completed results across publish attempts.
  let active
  const server=createServer({maxHeaderSize:4096,requestTimeout:10000,headersTimeout:5000},async(req,res)=>{
    res.setHeader('Cache-Control','no-store')
    const fail=status=>{res.writeHead(status);res.end()}
    if (req.url!=='/operon/readiness') return fail(404)
    if (req.method!=='GET') return fail(405)
    const revision=req.headers['x-operon-revision']
    const productId=req.headers['x-regular-product']??operonId
    if (!isRegularProductId(productId) || !version.safeParse(revision).success || req.headers['transfer-encoding'] ||
        (req.headers['content-length']??'0')!=='0') return fail(400)
    if (active && (active.revision!==revision || active.productId!==productId)) return fail(503)
    try {
      if (!active) active={revision,productId,result:Promise.resolve().then(()=>check(revision,productId))
        .then(value=>reportSchema.parse(value)).finally(()=>{active=undefined})}
      const result=await active.result
      if (result.revision!==revision) return fail(409)
      res.setHeader('Content-Type','application/json')
      res.end(JSON.stringify(result))
    } catch(error) { fail(error?.message==='DRAFT_CHANGED'?409:503) }
  })
  server.maxConnections=16
  return server
}

// No bot gateway, chat listener, Sheets writer, payment credentials or OAuth
// client secret. Only confirmed Discord IDs can enter the queue.
async function run(args,env,deps={}) {
  const {command,dbName,scope,serve}=argumentsFor(args,env)
  const config=discordSettings(JSON.parse(env.REGULAR27_DISCORD_CONFIG || '{}'))
  const token=env.REGULAR27_DISCORD_BOT_TOKEN
  if (!token || /\s/.test(token)) throw Error('INVALID_BOT_CONFIG')
  const checked=fn=>(deps.withClient ?? withAutomationClient)(async db=>{
    if ((await db.query('SELECT current_database() AS name')).rows[0]?.name!==dbName)
      throw Error('DATABASE_MISMATCH')
    await requireRoster(db,env.REGULAR27_SHEET_ID)
    return fn(db)
  })
  const make=deps.makeProvider ?? (cfg=>discordBot(cfg,token))
  async function readiness(revision,productId=operonId) {
    if (!isRegularProductId(productId)||!version.safeParse(revision).success) throw Error('INVALID_COMMAND')
    const targets=await checked(async db=>{
      const {rows:[row]}=productId===operonId
        ? await db.query('SELECT offer FROM regular27.intake WHERE singleton')
        : await db.query('SELECT offer FROM regular27.products WHERE product_id=$1',[productId])
      const offer=row?.offer
      if (offer?.productId!==productId||offer.year!==2027||offer.webPublished!==false||
          offer.revision!==revision) throw Error('DRAFT_CHANGED')
      return targetsFor(config,parseOffer(offer))
    })
    const mapped=targets.filter(t=>t.key)
    const available=mapped.length ? (await inspectPools(config,make,mapped)).classes : []
    const free=new Map(available.map(c=>[c.classId,c.remaining]))
    return reportSchema.parse({revision,classes:targets.map(({classId})=>({classId,remaining:free.get(classId)??null}))})
  }
  if (command==='readiness') return readiness(deps.revision,deps.productId)
  if (command==='inspect') {
    // No roster, database connection, invite, or student mutation. This does
    // not establish that the live offer's sections match these roles.
    const targets=Object.keys(config.classes).map(key=>({key,classId:key}))
    const {classes,...report}=await inspectPools(config,make,targets)
    return {scope:'discord-only',checkedRoles:classes.length,...report}
  }
  if (command==='check' || command==='preflight') {
    const {report,targets}=await checked(async db=>{
      await db.query('SELECT registration_id,discord_id,room_id FROM regular27.discord_links LIMIT 0')
      await db.query('SELECT registration_id FROM regular27.discord_eligible LIMIT 0')
      const {rows:[row]}=await db.query('SELECT offer FROM regular27.intake WHERE singleton')
      const targets=targetsFor(config,row?.offer)
      const classes=targets.map(({classId,label,key})=>({classId,label,mapped:!!key}))
      return {targets,report:{schema:'regular27',classes,configured:classes.length>0 && classes.every(c=>c.mapped)}}
    })
    if (command==='check') return report
    if (!report.configured) throw Error('MAPPING_REQUIRED')
    return inspectPools(config,make,targets)
  }
  const once=()=>checked(db=>deps.signal?.aborted ? 'empty' : runNextDiscord(db,config,make,scope))
  if (command==='one') return {discord:await once()}
  if (!serve) return workerLoop(once,deps)
  if (deps.signal?.aborted) return {stopped:true}
  const server=createReadinessServer(readiness)
  server.listen({host:'::',port:8791})
  await waitFor(server,'listening')
  try {
    if (command==='worker') return await workerLoop(once,deps)
    if (!deps.signal) await waitFor(server,'close')
    else if (!deps.signal.aborted) await waitFor(deps.signal,'abort')
    return {stopped:true}
  } finally {
    server.close()
    server.closeAllConnections()
  }
}

async function workerLoop(once,deps) {
  let backoff=5000
  while (!deps.signal?.aborted) {
    let delay
    try {
      const status=await once()
      if (status!=='empty') console.log(JSON.stringify({discord:status}))
      delay=status==='empty'||status==='stale' ? 4000 : 1000
      backoff=5000
    } catch {
      console.error('REGULAR_DISCORD_STEP_FAILED')
      delay=backoff
      backoff=Math.min(60000,backoff*2)
    }
    if (deps.signal?.aborted) break
    try {await (deps.pause ?? sleep)(delay,undefined,{signal:deps.signal})}
    catch (e) {if (!deps.signal?.aborted) throw e}
  }
  return {stopped:true}
}

module.exports={run,createReadinessServer}
if (require.main===module) {
  const controller=new AbortController()
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal,()=>controller.abort())
  run(process.argv.slice(2),process.env,{signal:controller.signal})
    .then(result=>console.log(JSON.stringify(result)))
    .catch(error=>{
      const safe=['INVALID_COMMAND','BOT_DISABLED','LOOP_DISABLED','INVALID_BOT_CONFIG','DATABASE_MISMATCH','MAPPING_REQUIRED']
      const issue=['auth','settings','role','room','network'].includes(error?.code)?'_'+error.code.toUpperCase():''
      console.error(safe.includes(error?.message)?error.message:'REGULAR_DISCORD_FAILED'+issue)
      process.exitCode=1
    })
}

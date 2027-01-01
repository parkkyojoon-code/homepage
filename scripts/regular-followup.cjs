/* eslint-disable @typescript-eslint/no-require-imports -- Dedicated Node entrypoint. */
const {setTimeout:sleep}=require('node:timers/promises')
const {z}=require('zod')
const {withAutomationClient}=require('../.regular-build/lib/daechion/database.js')
const {requireRoster}=require('../.regular-build/lib/regular/discord-store.js')

function plan(args,env) {
  const [task,command,dbName,studentKey,registrationId]=args
  const welcome=task==='welcome'
  const reissue=task==='reissue'
  const preflight=(welcome||reissue) && command==='preflight'
  if (task==='cards' && command==='verify' && args.length===2) {
    if (!env.REGULAR27_SHEET_ID?.trim()) throw Error('INVALID_COMMAND')
    if (env.REGULAR27_CARD_ENABLED!=='true') throw Error('FOLLOWUP_DISABLED')
    return {task,command,welcome:false}
  }
  if ((!welcome && !reissue && task!=='cards')||(!preflight && !['check',welcome?'one':'once','worker'].includes(command))||
      args.length!==(command==='one'?5:3)||!dbName||dbName!==env.REGULAR27_DATABASE_NAME||
      !env.REGULAR27_SHEET_ID?.trim()) throw Error('INVALID_COMMAND')
  const prefix=welcome?'REGULAR27_WELCOME':reissue?'REGULAR27_DISCORD_REISSUE':'REGULAR27_CARD'
  if (command!=='check' && !preflight && env[prefix+'_ENABLED']!=='true') throw Error('FOLLOWUP_DISABLED')
  if (command==='worker' && env[prefix+'_LOOP_ENABLED']!=='true') throw Error('LOOP_DISABLED')
  if (command==='one' && (!/^R27-\d{3,10}$/.test(studentKey)||!z.uuidv4().safeParse(registrationId).success))
    throw Error('INVALID_COMMAND')
  const from=env.REGULAR27_WELCOME_FROM
  if (welcome && command==='worker' && !z.iso.datetime({offset:true}).safeParse(from).success)
    throw Error('INVALID_CUTOFF')
  return {task,welcome,command,dbName,scope:command==='one'?{studentKey,registrationId}:{from}}
}

// Separate commands prevent a one-off welcome, a student reissue request or a
// failed Sheets read from triggering any other job.
function prepare(p,env,deps) {
  const sheetId=env.REGULAR27_SHEET_ID
  if (p.welcome || p.task==='reissue') {
    const {welcomeSettings,runNextWelcome}=require('../.regular-build/lib/regular/welcome.js')
    const {checkAlimtalkLinks,solapiAlimtalkProvider}=require('../.regular-build/lib/regular/alimtalk.js')
    const settings=welcomeSettings({sheetId,origin:env.REGULAR27_ORIGIN,notionUrl:env.REGULAR27_WELCOME_NOTION_URL})
    if (p.command!=='check' && env.REGULAR27_WELCOME_GUIDE_REVIEWED!=='true') throw Error('GUIDE_NOT_VERIFIED')
    if (p.command==='preflight') return async db=>{
      if (!deps.provider) checkAlimtalkLinks(settings)
      const {verifyWelcomeWeb}=require('../.regular-build/lib/regular/welcome-readiness.js')
      await verifyWelcomeWeb(db,settings,deps.fetch??fetch,p.task==='reissue')
      return 'web_checked'
    }
    const provider=deps.provider??solapiAlimtalkProvider({
      origin:settings.origin,notionUrl:settings.notionUrl,apiKey:env.SOLAPI_API_KEY,apiSecret:env.SOLAPI_API_SECRET,
      pfId:env.REGULAR27_ALIMTALK_PF_ID,
      templates:{
        online:env.REGULAR27_ALIMTALK_ONLINE_TEMPLATE_ID,
        offline:env.REGULAR27_ALIMTALK_OFFLINE_TEMPLATE_ID,
        reissue:env.REGULAR27_ALIMTALK_REISSUE_TEMPLATE_ID,
      },
    })
    if (p.task==='reissue') {
      const {runNextReissue}=require('../.regular-build/lib/regular/discord-reissue.js')
      const {verifyWelcomeWeb}=require('../.regular-build/lib/regular/welcome-readiness.js')
      return async db=>{
        // Avoid polling the public site while idle. Check its flags, roster,
        // DB and guide before reserving a fresh student-requested message.
        const pending=await db.query(`SELECT 1 FROM regular27.discord_reissues
          WHERE state='queued' OR (state='sending' AND reserved_at<=now()-interval '2 minutes') LIMIT 1`)
        if (!pending.rows.length) return 'empty'
        await verifyWelcomeWeb(db,settings,deps.fetch??fetch,true)
        return runNextReissue(db,provider,settings)
      }
    }
    return db=>runNextWelcome(db,provider,settings,p.scope,deps.fetch??fetch)
  }
  const {cardConfig,readCards,verifyCardSource}=require('../.regular-build/lib/regular/card-reader.js')
  const {cardApi}=require('../.regular-build/lib/regular/card-api.js')
  const {syncCards}=require('../.regular-build/lib/regular/cards.js')
  const cfg=cardConfig(JSON.parse(env.REGULAR27_CARD_CONFIG||'{}'))
  if (cfg.spreadsheetId===sheetId) throw Error('INVALID_CARD_TARGET')
  const api=deps.api??cardApi(env.REGULAR27_CARD_GOOGLE_CREDENTIALS,cfg.spreadsheetId)
  if (p.command==='verify') return ()=>verifyCardSource(api,cfg)
  return db=>syncCards(db,sheetId,(students,sections)=>readCards(api,cfg,students,sections))
}

async function run(args,env,deps={}) {
  const p=plan(args,env)
  const step=prepare(p,env,deps)
  if (p.command==='verify') return {cards:await step()}
  const once=()=>(deps.withClient??withAutomationClient)(async db=>{
    if ((await db.query('SELECT current_database() AS name')).rows[0]?.name!==p.dbName)
      throw Error('DATABASE_MISMATCH')
    if (p.command==='check') {
      await requireRoster(db,env.REGULAR27_SHEET_ID)
      await db.query(p.task==='reissue'?'SELECT receipt_id,state,recipient_hash FROM regular27.discord_reissues LIMIT 0':
        p.welcome?'SELECT receipt_id,state FROM regular27.welcome_messages LIMIT 0':
        'SELECT registration_id,status,shipping FROM regular27.card_board LIMIT 0')
      return 'config_checked'
    }
    return deps.signal?.aborted?'empty':step(db)
  })
  if (p.command!=='worker') return {[p.task]:await once()}
  let backoff=10000
  while (!deps.signal?.aborted) {
    let delay
    try {
      const status=await once()
      if (status!=='empty') console.log(JSON.stringify({[p.task]:status}))
      delay=p.task==='cards'?120000:(status==='empty'?5000:1000)
      backoff=10000
    } catch (error) {
      console.error(error?.message==='WELCOME_WEB_NOT_READY'?'WELCOME_WEB_NOT_READY':'REGULAR_FOLLOWUP_STEP_FAILED')
      delay=backoff
      backoff=Math.min(120000,backoff*2)
    }
    if (deps.signal?.aborted) break
    try {await (deps.pause??sleep)(delay,undefined,{signal:deps.signal})}
    catch(e) {if (!deps.signal?.aborted) throw e}
  }
  return {stopped:true}
}
module.exports={run}
if (require.main===module) {
  const controller=new AbortController()
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal,()=>controller.abort())
  run(process.argv.slice(2),process.env,{signal:controller.signal})
    .then(result=>console.log(JSON.stringify(result)))
    .catch(error=>{
      const safe=['INVALID_COMMAND','FOLLOWUP_DISABLED','LOOP_DISABLED','INVALID_CUTOFF','GUIDE_NOT_VERIFIED',
        'DATABASE_MISMATCH','WELCOME_WEB_NOT_READY','INVALID_CARD_TARGET','INVALID_CARD_CONFIG','INVALID_CARD_CREDENTIALS',
        'CARD_READ_UNCONFIRMED','CARD_SYNC_UNCONFIRMED','INVALID_WELCOME_CONFIG','ALIMTALK_CONFIGURATION_REQUIRED']
      console.error(safe.includes(error?.message)?error.message:'REGULAR_FOLLOWUP_FAILED')
      process.exitCode=1
    })
}

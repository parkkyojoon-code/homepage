/* eslint-disable @typescript-eslint/no-require-imports -- Node worker entrypoint. */
// Exactly one task per container, with its own DB role and existing loop switches.
const {withAutomationClient}=require('../.regular-build/lib/daechion/database.js')
const {daechionClient}=require('../.regular-build/lib/daechion/client.js')

async function checkLms(env,deps) {
  await (deps.withClient??withAutomationClient)(async db=>{
    await db.query('SELECT phone FROM daechion_orders.phone_claims LIMIT 0')
    await db.query('SELECT phone FROM daechion_automation.identity_phone_claims LIMIT 0')
  })
  // Browser session refresh persists credentials and is not a read-only check.
  const api=daechionClient({apiKey:env.DAECHION_API_KEY,fetcher:deps.fetcher})
  const me=await api.me()
  if (String(me.tenantId)!==env.DAECHION_TENANT_ID.trim()) throw Error('TENANT_MISMATCH')
  if (!['students:read','students:write','lectures:read','enrollments:write'].every(s=>me.scopes.includes(s)))
    throw Error('API_SCOPE_MISSING')
}

async function run(args,env,deps={}) {
  const [task,mode]=args
  if (!['billing','lms','cards','welcome','reissue'].includes(task) ||
    !(args.length===1 || (args.length===2 && mode==='verify'))) throw Error('INVALID_COMMAND')
  const db=env.REGULAR27_DATABASE_NAME
  if (!db?.trim()) throw Error('DATABASE_NAME_REQUIRED')
  const followup=['cards','welcome','reissue'].includes(task)
  const cli=followup ? require('./regular-followup.cjs') :
    task==='lms' ? require('./regular-lms.cjs') : require('./regular-billing.cjs')
  const invoke=command=>cli.run(followup?[task,command,db]:[command,db],env,deps)
  const checked=await invoke('check')
  if (followup ? checked[task]!=='config_checked' : !checked.rosterReady)
    throw Error('REGULAR_NOT_READY')
  if (deps.signal?.aborted) return {task,stopped:true}
  if (task==='lms') await checkLms(env,deps)
  else if (task==='cards') {
    // The isolated reader requires this switch even for its GET-only command.
    await cli.run(['cards','verify'],{...env,REGULAR27_CARD_ENABLED:'true'},deps)
  } else if (followup) await invoke('preflight')
  if (deps.signal?.aborted) return {task,stopped:true}
  if (mode==='verify') return {task,verified:true}
  // The billing CLI also supports polling only. Production requires both steps.
  if (task==='billing' && env.REGULAR27_BILLING_ENABLED!=='true') throw Error('BILLING_DISABLED')
  console.log(JSON.stringify({task,preflight:'passed'}))
  const result=await invoke('worker')
  return {task,stopped:result.stopped}
}

module.exports={run}
if (require.main===module) {
  const controller=new AbortController()
  for (const name of ['SIGINT','SIGTERM']) process.once(name,()=>controller.abort())
  run(process.argv.slice(2),process.env,{signal:controller.signal})
    .then(result=>console.log(JSON.stringify(result)))
    .catch(error=>{
      const safe=['INVALID_COMMAND','DATABASE_NAME_REQUIRED','DATABASE_MISMATCH','REGULAR_NOT_READY',
        'ROSTER_FILE_MISMATCH','DAECHION_DATABASE_NOT_CONFIGURED','INVALID_BILLING_CALLBACK',
        'BILLING_PROVIDER_NOT_CONFIGURED','BILLING_DISABLED','PAYMENT_DISABLED',
        'TENANT_MISMATCH','API_SCOPE_MISSING','LMS_DISABLED','LMS_CONFIGURATION_REQUIRED','REGULAR_LMS_CLAIM_SOURCES_REQUIRED',
        'CONTENT_BROWSER_DISABLED','CONTENT_BROWSER_AUTH_REQUIRED','REGULAR_LMS_BROWSER_RESTART_REQUIRED',
        'LOOP_DISABLED','START_TIME_REQUIRED','FOLLOWUP_DISABLED','INVALID_CUTOFF','GUIDE_NOT_VERIFIED',
        'WELCOME_WEB_NOT_READY','INVALID_CARD_TARGET','INVALID_CARD_CONFIG','INVALID_CARD_CREDENTIALS',
        'CARD_READ_UNCONFIRMED','INVALID_WELCOME_CONFIG','ALIMTALK_CONFIGURATION_REQUIRED']
      console.error(safe.includes(error?.message)?error.message:'REGULAR_LIVE_FAILED')
      // An unrecoverable Chromium failure may leave open handles and a DB lock.
      process.exit(1)
    })
}

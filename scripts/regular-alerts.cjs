/* eslint-disable @typescript-eslint/no-require-imports -- Independent regular enrollment monitor. */
const {setTimeout:pause}=require('node:timers/promises')
const {withAutomationClient}=require('../.regular-build/lib/daechion/database.js')
const {dispatchOneAlert}=require('../.regular-build/lib/regular/alert-dispatch.js')
const {checkNextDelivery}=require('../.regular-build/lib/regular/delivery-checks.js')
const {sendNextCode}=require('../.regular-build/lib/regular/recipient-verification.js')
const {operatorAlimtalk}=require('../.regular-build/lib/regular/alert-provider.js')

// The monitor must run independently of billing, LMS and student notifications.
async function run(args,env,deps={}){
  const [command]=args
  if(args.length!==1||!['check','worker'].includes(command))throw Error('INVALID_COMMAND')
  if(command==='worker'&&env.REGULAR27_ALERTS_ENABLED!=='true')throw Error('ALERTS_DISABLED')
  const dbName=env.REGULAR27_DATABASE_NAME, file=env.REGULAR27_SHEET_ID
  if(!dbName?.trim()||!file?.trim())throw Error('WRONG_TARGET')
  const withDb=fn=>(deps.withClient??withAutomationClient)(async db=>{
    const {rows:[s]}=await db.query(`SELECT current_database()=$1 AND roster_file=$2
      AND roster_imported_at IS NOT NULL AS ready FROM regular27.intake WHERE singleton`,[dbName,file])
    if(!s?.ready)throw Error('WRONG_TARGET')
    return fn(db)
  })
  const inspect=deps.inspect??operatorAlimtalk({
    apiKey:env.SOLAPI_API_KEY,apiSecret:env.SOLAPI_API_SECRET,pfId:env.REGULAR27_ALIMTALK_PF_ID,
    templates:{registration:env.REGULAR27_ALERT_REGISTRATION_ID,
      noGuardian:env.REGULAR27_ALERT_NO_GUARDIAN_ID,error:env.REGULAR27_ALERT_ERROR_ID}
  })
  await withDb(async db=>{
    await db.query('SELECT registration_id,event_key,kind FROM regular27.alert_candidates LIMIT 0')
    await db.query('SELECT registration_since,error_since,registration_verified,error_verified FROM regular27.alert_settings LIMIT 0')
    await db.query('SELECT id FROM regular27.recipient_checks LIMIT 0')
    await db.query('SELECT receipt_id FROM regular27.delivery_receipts LIMIT 0')
    await db.query('SELECT registration_id,event_key FROM regular27.alert_deliveries LIMIT 0')
  })
  if(command==='check'){
    const provider=await inspect()
    return {verified:true,templates:provider.ready,verificationReady:!!provider.sendCode}
  }
  console.log(JSON.stringify({task:'alerts',preflight:'passed'}))
  let sender,nextCheck=0
  const now=deps.now??Date.now
  while(!deps.signal?.aborted){
    let wait=20000
    // A template check outage must not suspend reconciliation of sent messages.
    try {
      const result=await withDb(db=>checkNextDelivery(db,{
        apiKey:env.SOLAPI_API_KEY,apiSecret:env.SOLAPI_API_SECRET
      },deps.fetch??fetch))
      if(result!=='empty')wait=500
    }catch{ console.error('REGULAR_DELIVERY_STEP_FAILED') }
    if(deps.signal?.aborted)break
    try{
      if(!sender||now()>=nextCheck){
        sender=await inspect()
        nextCheck=now()+300000
        console.log(JSON.stringify({task:'alerts',templates:sender.ready,verificationReady:!!sender.sendCode}))
      }
      if(deps.signal?.aborted)break
      if(sender.sendCode){
        try {
          if(await withDb(db=>sendNextCode(db,sender.sendCode))!=='empty')wait=500
        }catch{console.error('REGULAR_RECIPIENT_STEP_FAILED')}
      }
      if(deps.signal?.aborted)break
      const state=await withDb(db=>dispatchOneAlert(db,sender))
      if(state==='review'||state==='accepted'){
        console.log(JSON.stringify({task:'alerts',state}))
        wait=500
      }
    }catch{
      // A failed approval check suspends sends. An old heartbeat is visible in admin.
      console.error('REGULAR_ALERT_STEP_FAILED')
    }
    await (deps.pause??pause)(wait,undefined,{signal:deps.signal}).catch(e=>{if(!deps.signal?.aborted)throw e})
  }
  return {stopped:true}
}
module.exports={run}
if(require.main===module){
  const controller=new AbortController()
  for(const sig of ['SIGINT','SIGTERM'])process.once(sig,()=>controller.abort())
  run(process.argv.slice(2),process.env,{signal:controller.signal})
    .then(result=>console.log(JSON.stringify(result)))
    .catch(()=>{console.error('REGULAR_ALERT_STARTUP_FAILED');process.exitCode=1})
}

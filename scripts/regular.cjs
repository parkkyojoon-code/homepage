/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS entry point for the isolated regular build. */
/* Explicit operator commands. Never run migrations or contact Google at web startup. */
const {readFileSync}=require('node:fs')
const {setTimeout:pause}=require('node:timers/promises')
const path=require('node:path')
const {withAutomationClient}=require('../.regular-build/lib/daechion/database.js')
const {googleSheetsApi}=require('../.regular-build/lib/daechion/google-sheets.js')
const {parseOffer}=require('../.regular-build/lib/regular/policy.js')
const {seedJanuary,rosterTargets,syncOne,requeueReview,checkRoster,missingRosterMonths}=require('../.regular-build/lib/regular/worker.js')

const reliability=['012_access_checks.sql','013_bill_closure.sql','014_delivery_checks.sql','015_incident_times.sql','016_recipient_verification.sql']
const safeguards=['017_roster_writes.sql','018_lms_safeguards.sql','019_notice_holds.sql']
const processing=['020_billing_recovery.sql','021_lms_recovery.sql','022_welcome_recovery.sql']
const updates={
  'migrate-billing':'002_billing.sql','migrate-lms':'003_lms.sql','migrate-discord':'004_discord.sql',
  'migrate-welcome':'005_welcome.sql','migrate-recovery':'006_recovery.sql','migrate-admin-edits':'007_admin_edits.sql',
  'migrate-manual-lms':'008_manual_lms.sql','migrate-external-paid':'009_external_paid.sql',
  'migrate-products':'010_products.sql',
  'migrate-alerts':'011_operational_alerts.sql',
  'migrate-reliability':reliability,
  'migrate-safeguards':safeguards,
  'migrate-processing':processing,
}

// One operation per connection. A stop finishes the current Sheets write and
// its DB acknowledgement but never starts draining the rest of the queue.
async function rosterLoop(checked,api,targets,deps) {
  const {signal}=deps
  let backoff=5000, warnAfter=0
  while(!signal?.aborted){
    let delay
    try {
      const result=await checked(async db=>{
        if(signal?.aborted)return {status:'empty'}
        const status=await syncOne(db,api,targets)
        // Also detect missing months during a continuous stream of other jobs.
        const missing=Date.now()>=warnAfter && status!=='empty' ? await missingRosterMonths(db,targets) : []
        return {status,missing}
      })
      if(result.missing?.length) {
        console.warn(JSON.stringify({roster:'missing-month',months:result.missing}))
        warnAfter=Date.now()+300000
      }
      const idle=result.status==='empty'||result.status==='missing-month'
      if(!idle)console.log(JSON.stringify({roster:result.status}))
      // Up to six reads per correction. Leave room for metadata checks.
      delay=idle?10000:7000
      backoff=5000
    } catch (error) {
      if(['DATABASE_MISMATCH','ROSTER_FILE_MISMATCH','DAECHION_DATABASE_NOT_CONFIGURED'].includes(error?.message))
        throw error
      console.error('REGULAR_ROSTER_STEP_FAILED')
      delay=backoff
      backoff=Math.min(60000,backoff*2)
    }
    if(signal?.aborted)break
    try {await (deps.pause??pause)(delay,undefined,{signal})}
    catch(error) {if(!signal?.aborted)throw error}
  }
  return {stopped:true}
}

async function run(args,env,deps={}) {
  const [command, dbName, ...extra]=args
  const sheets=['seed-january','sync-one','check','worker'].includes(command)
  if((!sheets&&!['migrate','set-offer','recheck'].includes(command)&&!Object.hasOwn(updates,command))||
      !dbName?.trim()||extra.length!==(command==='recheck'?1:0))
    throw Error('INVALID_COMMAND')
  const checked=fn=>(deps.withClient??withAutomationClient)(async db=>{
    const {rows:[info]}=await db.query('SELECT current_database() AS name')
    if(info?.name!==dbName)throw Error('DATABASE_MISMATCH')
    return fn(db)
  })
  if(sheets){
    const file=env.REGULAR27_SHEET_ID
    if((command!=='check'&&env.REGULAR27_SHEETS_ENABLED!=='true')||!file||
        [env.GOOGLE_SHEET_ID,env.DAECHION_SHEETS_SPREADSHEET_ID,env.DAECHION_ORDER_SHEETS_SPREADSHEET_ID].includes(file))
      throw Error('SHEETS_DISABLED')
    if(command==='worker'&&env.REGULAR27_SHEETS_LOOP_ENABLED!=='true')throw Error('LOOP_DISABLED')
    const targets=rosterTargets(file,env.REGULAR27_MONTH_GIDS)
    const api=deps.api??googleSheetsApi(env.REGULAR27_GOOGLE_CREDENTIALS)
    if(command==='worker')return rosterLoop(checked,api,targets,deps)
    return checked(async db=>{
      if(command==='check')return checkRoster(db,api,targets)
      if(command==='seed-january')return seedJanuary(db,api,targets['2027-01'])
      return {status:await syncOne(db,api,targets)}
    })
  }
  return checked(async db=>{
    if(command==='recheck')return requeueReview(db,extra[0])
    if(command.startsWith('migrate')){
      const upgrade=command==='migrate-reliability'||command==='migrate-alerts'
      const files=command==='migrate'?['001_initial.sql',...Object.values(updates).flat()]:
        command==='migrate-alerts'?[updates[command],...reliability]:[updates[command]].flat()
      await db.query('BEGIN')
      try{
        await db.query("SET LOCAL lock_timeout='5s'")
        if(command==='migrate-processing'){
          const {rows:[schema]}=await db.query(`SELECT to_regclass('regular27.lms_guard') IS NOT NULL
            AND EXISTS(SELECT FROM pg_constraint WHERE conrelid='regular27.discord_pauses'::regclass
              AND conname='notice_hold_registration')
            AND to_regclass('regular27.bill_actions') IS NULL AS ready`)
          if(!schema.ready)throw Error('PROCESSING_REQUIRES_SCHEMA_019')
        }
        if(command==='migrate-safeguards'){
          const {rows:[schema]}=await db.query(`SELECT to_regclass('regular27.recipient_checks') IS NOT NULL
            AND to_regclass('regular27.lms_bill_checks') IS NULL AS ready`)
          if(!schema.ready)throw Error('SAFEGUARDS_REQUIRE_SCHEMA_016')
        }
        for(const file of files)await db.query(readFileSync(path.resolve(__dirname,'../db/regular',file),'utf8'))
        if(command==='migrate-safeguards'){
          await db.query(readFileSync(path.resolve(__dirname,'../db/regular-ops/safeguard-roles.sql'),'utf8'))
          await require('./regular-roster-access.cjs').upgradeWriteTracking(db)
        }
        // The upgraded workers need their new column grants before the web
        // service can list another course. A missing role rolls back 010.
        if(command==='migrate-products')
          await db.query(readFileSync(path.resolve(__dirname,'../db/regular-ops/product-roles.sql'),'utf8'))
        if(command==='migrate-processing'){
          await db.query(readFileSync(path.resolve(__dirname,'../db/regular-ops/billing-recovery-roles.sql'),'utf8'))
          await db.query(readFileSync(path.resolve(__dirname,'../db/regular-ops/welcome-recovery-roles.sql'),'utf8'))
        }
        if(upgrade||command==='migrate'||command==='migrate-safeguards'||command==='migrate-processing')
          await db.query(readFileSync(path.resolve(__dirname,'../db/regular-ops/alert-candidates.sql'),'utf8'))
        if(upgrade){
          await db.query(readFileSync(path.resolve(__dirname,'../db/regular-ops/alert-roles.sql'),'utf8'))
          await db.query(readFileSync(path.resolve(__dirname,'../db/regular-ops/reliability-roles.sql'),'utf8'))
        }
        // A fresh schema has no roster login. Only an explicit upgrade may
        // extend the previous worker's exact set of column permissions.
        if(command==='migrate-admin-edits')
          await require('./regular-roster-access.cjs').upgradeRosterAccess(db)
        if(command==='migrate-external-paid')
          await require('./regular-roster-access.cjs').upgradeExternalPaid(db)
        await db.query('COMMIT')
      }catch(e){await db.query('ROLLBACK');throw e}
      return {schema:'regular27'}
    }
    if(command==='set-offer'){
      const offer=parseOffer(JSON.parse(env.REGULAR27_OFFER_JSON))
      if(offer.year!==2027||offer.productId==='operon-2027'||offer.webPublished!==undefined)
        throw Error('INVALID_OFFER')
      const updated=await db.query(`UPDATE regular27.intake SET offer=$1::jsonb WHERE singleton AND
          COALESCE(offer->>'revision','')=$2 AND $3<>$2 AND
          COALESCE(offer->>'productId','')<>'operon-2027' RETURNING singleton`,
        [JSON.stringify(offer),env.REGULAR27_PREVIOUS_REVISION||'',offer.revision])
      if(updated.rows.length!==1)throw Error('OFFER_CHANGED')
      return {saved:true}
    }
    throw Error('INVALID_COMMAND')
  })
}
module.exports={run}
if(require.main===module){
  const controller=new AbortController()
  if(process.argv[2]==='worker')
    for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>controller.abort())
  run(process.argv.slice(2),process.env,{signal:controller.signal})
  .then(r=>console.log(JSON.stringify(r)))
  .catch(e=>{
    const safe=['INVALID_COMMAND','SHEETS_DISABLED','LOOP_DISABLED','DATABASE_MISMATCH','INVALID_OFFER','OFFER_CHANGED',
      'UNEXPECTED_ACCESS','SCHEMA_INCOMPLETE',
      'SHEETS_CREDENTIALS_REQUIRED','DAECHION_DATABASE_NOT_CONFIGURED','ROSTER_LAYOUT_MISMATCH',
      'ROSTER_FILE_MISMATCH','INVALID_STUDENT_KEY','INVALID_ROSTER_TARGETS','INVALID_INITIAL_ROSTER','INITIAL_ROSTER_ALREADY_IMPORTED','REGULAR_ROSTER_READ_UNCONFIRMED']
    console.error(safe.includes(e.message)?e.message:'REGULAR_OPERATION_FAILED')
    process.exitCode=1
  })
}

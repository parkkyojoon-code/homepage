/* eslint-disable @typescript-eslint/no-require-imports -- Railway one-shot, separate from the web process. */
'use strict'
const {Client}=require('pg')
const {run}=require('./regular.cjs')
const {install,assertScope}=require('./regular-roster-access.cjs')
const {rosterTargets}=require('../.regular-build/lib/regular/worker.js')
const {googleSheetsApi}=require('../.regular-build/lib/daechion/google-sheets.js')

function guard(ok,reason='INVALID_TARGET'){
  if(!ok)throw Error(reason)
}

// Neither phase can start registration, publish rows, or poll a job queue.
// The initial role installer and the Google client never run together.
async function execute(env,createClient=options=>new Client(options)){
  const name=env.REGULAR27_DATABASE_NAME
  const file=env.REGULAR27_SHEET_ID
  const setup=env.REGULAR27_SETUP_DATABASE_URL
  const google=env.REGULAR27_GOOGLE_CREDENTIALS
  guard(env.RAILWAY_PROJECT_NAME==='pkjmath 홈페이지'&&env.RAILWAY_ENVIRONMENT_NAME==='production'&&
    env.RAILWAY_SERVICE_NAME==='regular27-roster'&&name==='railway'&&env.DAECHION_DATABASE_URL&&
    !!setup!==!!google&&!Object.entries(env).some(([k,v])=>k.startsWith('REGULAR27_')&&
      k.endsWith('_ENABLED')&&v!=='false'))
  const url=new URL(env.DAECHION_DATABASE_URL)
  guard(url.username==='regular27_roster'&&/^[A-Za-z0-9]{48,96}$/.test(url.password)&&
    url.protocol==='postgresql:'&&url.hostname.endsWith('.railway.internal')&&url.port==='5432'&&
    url.pathname==='/'+name&&!url.search&&!url.hash)
  const targets=rosterTargets(file,env.REGULAR27_MONTH_GIDS)
  guard(file&&Object.keys(targets).length===12,'INVALID_ROSTER_TARGETS')
  const connection=setup?new URL(setup):url
  if(setup)guard(connection.host===url.host&&connection.protocol===url.protocol&&
    connection.pathname===url.pathname&&!connection.search&&!connection.hash&&
    connection.username==='postgres'&&connection.password)
  const db=createClient({connectionString:connection.href,connectionTimeoutMillis:10000,
    statement_timeout:20000,idle_in_transaction_session_timeout:120000})
  db.on('error',()=>{})
  await db.connect()
  try {
    const {rows:[target]}=await db.query('SELECT current_database() AS name, current_user AS login')
    guard(target?.name===name&&target.login===connection.username,'WRONG_DATABASE')
    if(setup){
      const {rows}=await db.query('SELECT 1 FROM regular27.intake WHERE singleton AND roster_file=$1 AND january_gid=$2',
        [file,targets['2027-01'].monthGid])
      guard(rows.length===1,'ROSTER_FILE_MISMATCH')
      await install(db,url.password)
      return {scope:'regular27-roster-install',installed:true}
    }
    await db.query('BEGIN READ ONLY')
    await assertScope(db)
    const report=await run(['check',name],env,{withClient:fn=>fn(db),api:googleSheetsApi(google,file)})
    guard(report.roster==='checked'&&report.months.length===12,'ROSTER_LAYOUT_MISMATCH')
    await db.query('COMMIT')
    return {scope:'regular27-roster-check',roster:report.roster,months:report.months.length,
      missing:report.missingMonths.length,readOnly:true}
  }finally{await db.end()}
}
module.exports={execute}
if(require.main===module)execute(process.env).then(report=>console.log(JSON.stringify(report))).catch(e=>{
  const safe=['INVALID_TARGET','WRONG_DATABASE','UNSAFE_SETUP','EXISTING_SCHEMA_OR_ROLE','SCHEMA_INCOMPLETE',
    'UNEXPECTED_ACCESS','ROSTER_FILE_MISMATCH','ROSTER_LAYOUT_MISMATCH','INVALID_ROSTER_TARGETS',
    'SHEETS_CREDENTIALS_REQUIRED','REGULAR_ROSTER_READ_UNCONFIRMED','DATABASE_MISMATCH','SHEETS_DISABLED']
  console.error(JSON.stringify({scope:'regular27-roster-error',reason:safe.includes(e?.message)?e.message:'CHECK_FAILED',
    code:/^[0-9A-Z]{5}$/.test(e?.code)?e.code:''}))
  process.exitCode=1
})

/* eslint-disable @typescript-eslint/no-require-imports -- Operator-only Railway shell entrypoint. */
'use strict'
const {Client}=require('pg')
const {seed,dbName}=require('./seed.cjs')
const {settings}=require('./config.cjs')
const {run}=require('../../../scripts/regular-followup.cjs')

// Run only from a private container shell. Neither build, startup, HTTP nor
// re-deployment invokes this entrypoint. One PG session serializes both sends.
async function operate(db,command,env,dispatch=run) {
  if(require('./paid.cjs').mode(env)!=='socket')throw Error('LINK_CHECK_REFUSED')
  const cfg={...env,...settings(env)}
  if (command==='prepare') {
    await seed(db,{name:env.REGULAR27_QA_NAME,studentPhone:env.REGULAR27_QA_PHONE})
    return {prepared:true}
  }
  const {rows:[record]}=await db.query("SELECT pg_try_advisory_lock(27990027) AS locked")
  if (!record?.locked) throw Error('LINK_CHECK_BUSY')
  try {
    const {rows:[scope]}=await db.query("SELECT registration_id,student_key FROM regular27.discord_eligible "+
      "WHERE student_key='R27-990027' AND (SELECT count(*) FROM regular27.registrations)=1 "+
      "AND (SELECT count(*) FROM regular27.students)=1 AND NOT EXISTS(SELECT FROM regular27.bills)")
    if (!scope) throw Error('LINK_CHECK_SCOPE')
    const {rows:[status]}=await db.query("SELECT "+
      "(SELECT state FROM regular27.welcome_messages) AS welcome,"+
      "(SELECT state FROM regular27.discord_reissues ORDER BY requested_at DESC LIMIT 1) AS latest,"+
      "(SELECT count(*)::int FROM regular27.discord_reissues WHERE state<>'queued') AS dispatched,"+
      "(SELECT count(*)::int FROM regular27.discord_reissues WHERE state='queued') AS pending,"+
      "EXISTS(SELECT FROM regular27.discord_sessions WHERE candidate_id IS NOT NULL) AS returned,"+
      "EXISTS(SELECT FROM regular27.discord_links WHERE discord_id IS NOT NULL OR state<>'issued') AS bound")
    if (command==='status') return status
    if (status.bound) throw Error('LINK_CHECK_BOUND')
    const step=args=>dispatch(args,cfg,{withClient:fn=>fn(db)})
    if (command==='preflight') {
      await step(['welcome','preflight',dbName])
      return step(['reissue','preflight',dbName])
    }
    if (command==='send-welcome' && !status.welcome && !status.dispatched && !status.pending) {
      await step(['reissue','preflight',dbName])
      cfg.REGULAR27_WELCOME_ENABLED='true'
      return step(['welcome','one',dbName,scope.student_key,scope.registration_id])
    }
    if (command==='send-reissue' && status.welcome==='accepted' && status.pending===1 && !status.dispatched)
      return step(['reissue','once',dbName])
    throw Error('LINK_CHECK_REFUSED')
  } finally { await db.query('SELECT pg_advisory_unlock(27990027)') }
}
async function main() {
  if (process.argv.length!==3) throw Error('LINK_CHECK_COMMAND')
  const db=new Client({host:'/tmp',port:5432,user:'postgres',database:dbName,connectionTimeoutMillis:5000})
  await db.connect()
  try { console.log(JSON.stringify(await operate(db,process.argv[2],process.env))) }
  finally { await db.end() }
}
if (require.main===module) main().catch(()=>{console.error('LINK_CHECK_STOPPED');process.exitCode=1})
module.exports={operate}

/* eslint-disable @typescript-eslint/no-require-imports -- Standalone Railway command. */
'use strict'
const {readFileSync}=require('node:fs')
const path=require('node:path')
const {Client}=require('pg')
const {januaryRoster}=require('../.regular-build/lib/regular/sheets.js')
const {insertJanuary,rosterTargets}=require('../.regular-build/lib/regular/worker.js')
const {automationTransaction}=require('../.regular-build/lib/daechion/automation-store.js')
const {run}=require('./regular-discord.cjs')
const {discordBot}=require('../.regular-build/lib/regular/discord-rest.js')
const {readOperon}=require('../.regular-build/lib/regular/operon.js')
const {saveInitialDraft,addDraftCampus,readDraft,summary}=require('./regular-operon-draft.cjs')

const migrations=['001_initial','002_billing','003_lms','004_discord','005_welcome','006_recovery','007_admin_edits','008_manual_lms','009_external_paid','010_products','011_operational_alerts',
      '012_access_checks','013_bill_closure','014_delivery_checks','015_incident_times','016_recipient_verification',
      '017_roster_writes','018_lms_safeguards','019_notice_holds',
      '020_billing_recovery','021_lms_recovery','022_welcome_recovery']
const role='regular27_discord'
const safe=new Set(['INVALID_TARGET','UNSAFE_SETUP','EXISTING_SCHEMA_OR_ROLE','INVALID_INITIAL_ROSTER',
  'DRAFT_MAPPING','DRAFT_NOT_EMPTY_OR_NOT_READY','DRAFT_MISMATCH','INVALID_DRAFT','DRAFT_EXPIRED','DRAFT_CAMPUS_EXISTS',
  'REGULAR_ROSTER_READ_UNCONFIRMED','WRONG_DATABASE','UNEXPECTED_ACCESS','SCHEMA_INCOMPLETE','ROSTER_READ_EXPIRED'])
function guard(ok,reason='UNSAFE_SETUP') {
  if(!ok)throw Error(reason)
}

// A partial or existing installation needs an explicit migration plan. Never
// modify, replace or take over an existing role, schema, or student record.
async function install(db,entries,target,password) {
  guard(/^[A-Za-z0-9]{48,96}$/.test(password))
  return automationTransaction(db,async()=>{
    await db.query("SET LOCAL lock_timeout='5s'")
    const {rows:[state]}=await db.query(`SELECT to_regnamespace('regular27') IS NOT NULL AS present,
      EXISTS(SELECT 1 FROM pg_roles WHERE rolname='regular27_discord') AS taken`)
    guard(!state.present&&!state.taken,'EXISTING_SCHEMA_OR_ROLE')
    for(const file of migrations)
      await db.query(readFileSync(path.resolve(__dirname,'../db/regular',file+'.sql'),'utf8'))
    await db.query(readFileSync(path.resolve(__dirname,'../db/regular-ops/alert-candidates.sql'),'utf8'))
    const result=await insertJanuary(db,entries,target)
    // Keep the login secret out of SQL text, process arguments and reports.
    await db.query("SELECT set_config('regular27.init_password',$1,true) IS NOT NULL AS configured",[password])
    await db.query(`DO $role$
      BEGIN
        EXECUTE format('CREATE ROLE regular27_discord LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 5 PASSWORD %L',
          current_setting('regular27.init_password'));
      END $role$`)
    await db.query(`GRANT USAGE ON SCHEMA regular27 TO regular27_discord;
      GRANT SELECT(singleton,roster_imported_at,roster_file,offer) ON regular27.intake TO regular27_discord;
      GRANT SELECT(product_id,offer) ON regular27.products TO regular27_discord;
      GRANT SELECT(registration_id,student_key,class_id,class_label)
        ON regular27.discord_eligible TO regular27_discord;
      GRANT SELECT(id,section) ON regular27.registrations TO regular27_discord;
      GRANT SELECT(registration_id,discord_id,bound_at,state,guild_id,role_id,category_id,
        invite_until,invite_requested,role_started,room_started,room_id,next_try,failures,lease,lease_until),
        UPDATE(state,issue,guild_id,role_id,category_id,invite_code,invite_until,invite_requested,
        role_started,room_started,room_id,ready_at,next_try,failures,lease,lease_until)
        ON regular27.discord_links TO regular27_discord`)
    await assertScope(db)
    return result
  })
}

async function assertScope(db){
  const {rows:[s]}=await db.query(`SELECT
    to_regclass('regular27.discord_pauses') IS NOT NULL AND
    to_regclass('regular27.discord_reissues') IS NOT NULL AND
    to_regclass('regular27.admin_edits') IS NOT NULL AND
    to_regclass('regular27.confirmed_enrollments') IS NOT NULL AS complete,
    has_column_privilege('regular27_discord','regular27.discord_links','state','UPDATE') AS permitted,
    has_column_privilege('regular27_discord','regular27.discord_links','invite_code','SELECT') OR
    has_column_privilege('regular27_discord','regular27.discord_links','token_hash','SELECT') OR
    has_any_column_privilege('regular27_discord','regular27.registrations','INSERT,UPDATE,REFERENCES') OR
    EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid=to_regclass('regular27.registrations')
      AND a.attnum>0 AND NOT a.attisdropped AND a.attname NOT IN ('id','section')
      AND has_column_privilege('regular27_discord',a.attrelid,a.attnum,'SELECT')) OR
    EXISTS (SELECT 1 FROM pg_class t JOIN pg_namespace n ON t.relnamespace=n.oid
      WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_%'
        AND t.relkind IN ('r','p','v','m','f') AND has_schema_privilege('regular27_discord',n.oid,'USAGE')
        AND NOT (n.nspname='regular27' AND t.relname IN ('intake','products','discord_links','discord_eligible','registrations'))
        AND has_any_column_privilege('regular27_discord',t.oid,'SELECT,INSERT,UPDATE,REFERENCES')) AS extra`)
  guard(s.complete,'SCHEMA_INCOMPLETE')
  guard(s.permitted&&!s.extra,'UNEXPECTED_ACCESS')
  const {rows:[p]}=await db.query(`SELECT
    has_column_privilege('regular27_discord','regular27.products','offer','SELECT') AND
    has_column_privilege('regular27_discord','regular27.products','product_id','SELECT') AND
    NOT has_any_column_privilege('regular27_discord','regular27.products','UPDATE,INSERT,REFERENCES') AND
    NOT has_table_privilege('regular27_discord','regular27.products','TRUNCATE,DELETE') AS scoped`)
  guard(p?.scoped,'UNEXPECTED_ACCESS')
}

function scopedRead(raw,file){
  const data=JSON.parse(raw)
  guard(data.file===file&&typeof data.token==='string'&&data.token.length>30&&
    Number.isSafeInteger(data.until)&&data.until>Date.now()&&data.until<=Date.now()+1800000,'ROSTER_READ_EXPIRED')
  return {async call(method,p,body) {
    const prefix='/spreadsheets/'+file
    guard(method==='GET'&&body===undefined&&Date.now()<data.until&&
      (p.startsWith(prefix+'?fields=')||p.startsWith(prefix+'/values:batchGet?')))
    const result=await fetch('https://sheets.googleapis.com/v4'+p,{method,redirect:'error',
      signal:AbortSignal.timeout(15000),headers:{Authorization:'Bearer '+data.token}})
    guard(result.ok,'REGULAR_ROSTER_READ_UNCONFIRMED')
    return result.json()
  }}
}

async function execute(env){
  const name=env.REGULAR27_DATABASE_NAME
  const file=env.REGULAR27_SHEET_ID
  const url=new URL(env.DAECHION_DATABASE_URL)
  const setup=(env.REGULAR27_SETUP_DATABASE_URL||'').trim()
  const seed=(env.REGULAR27_SEED_READ||'').trim()
  const draft=(env.REGULAR27_INITIAL_DRAFT||'').trim()
  guard(env.RAILWAY_SERVICE_NAME==='regular27-discord'&&env.RAILWAY_ENVIRONMENT_NAME==='production'&&
    env.RAILWAY_PROJECT_NAME==='pkjmath 홈페이지'&&name&&file&&url.username===role&&
    url.protocol==='postgresql:'&&url.hostname.endsWith('.railway.internal')&&url.pathname==='/'+name&&
    !url.search&&!url.hash&&!Object.entries(env).some(([k,v])=>k.startsWith('REGULAR27_')&&k.endsWith('_ENABLED')&&v==='true'),
    'INVALID_TARGET')
  if(draft)guard(setup&&!seed&&!env.REGULAR27_DISCORD_BOT_TOKEN&&env.REGULAR27_DISCORD_CONFIG)
  if(!env.REGULAR27_DISCORD_BOT_TOKEN&&(!setup||(!seed&&!draft)))return {scope:'regular27-idle'}
  if(setup){
    const admin=new URL(setup)
    guard(!env.REGULAR27_DISCORD_BOT_TOKEN&&(seed||draft)&&admin.protocol===url.protocol&&
      admin.host===url.host&&admin.pathname===url.pathname&&!admin.search&&!admin.hash&&admin.username!==role)
  }else guard(!seed&&env.REGULAR27_DISCORD_BOT_TOKEN)
  const db=new Client({connectionString:setup||url.href,connectionTimeoutMillis:10000,
    statement_timeout:20000,idle_in_transaction_session_timeout:30000})
  db.on('error',()=>{})
  await db.connect()
  try{
    const {rows:[target]}=await db.query("SELECT current_database() AS name,current_user AS login")
    guard(target.name===name,'WRONG_DATABASE')
    if(draft){
      await assertScope(db)
      const input=readDraft(draft,file)
      const save=input.action==='add-campus'?addDraftCampus:saveInitialDraft
      return await save(db,input,JSON.parse(env.REGULAR27_DISCORD_CONFIG),file)
    }
    if(setup){
      const january=rosterTargets(file,env.REGULAR27_MONTH_GIDS)['2027-01']
      const entries=await januaryRoster(scopedRead(seed,file),january)
      const result=await install(db,entries,january,url.password)
      return {scope:'regular27-install',...result}
    }
    guard(target.login===role,'UNEXPECTED_ACCESS')
    await db.query('BEGIN READ ONLY')
    await assertScope(db)
    const report=await run(['check',name],env,{withClient:fn=>fn(db)})
    const {current}=await readOperon(db)
    await db.query('COMMIT')
    // Use a single live channel inventory for both the installation report and
    // the exact draft check. A draft may use only some configured campuses.
    let snapshot
    const makeProvider=cfg=>({
      async inspectServer(ids){
        if(!snapshot) snapshot=await discordBot(cfg,env.REGULAR27_DISCORD_BOT_TOKEN).inspectServer(ids)
        return {...snapshot,categories:snapshot.categories.filter(c=>ids.includes(c.categoryId))}
      },
    })
    const server=await run(['inspect'],env,{makeProvider})
    let rooms
    if(current && current.offer.webPublished===false){
      const result=await run(['readiness',name],env,{
        revision:current.offer.revision,withClient:fn=>fn(db),makeProvider,
      })
      rooms=result.classes.map(c=>c.remaining)
    }
    return {...server,scope:'regular27-check',roster:true,schemaReady:true,
      activeClasses:report.classes.length,configured:report.configured,
      ...(rooms?{draftRoomSlots:rooms,draftRoomsReady:rooms.every(n=>n!==null&&n>0)}:{}),
      ...(current?{published:current.offer.webPublished,...summary(current.settings)}:{})}
  }finally{await db.end()}
}

module.exports={install,execute}
if(require.main===module)execute(process.env).then(r=>console.log(JSON.stringify(r))).catch(e=>{
  const reason=safe.has(e?.message)?e.message:'SETUP_FAILED'
  const code=/^[0-9A-Z]{5}$/.test(e?.code)?e.code:''
  console.error(JSON.stringify({scope:'regular27-error',reason,code}))
  process.exitCode=1
})

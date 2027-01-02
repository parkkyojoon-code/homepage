/* eslint-disable @typescript-eslint/no-require-imports -- Standalone Railway command. */
'use strict'
const {automationTransaction}=require('../.regular-build/lib/daechion/automation-store.js')

// One allowlist for both GRANT and the effective permission check. A new column
// in any of these tables must stay private by default.
const originalReads={
  intake:'singleton,roster_imported_at,roster_file,master_gid,january_gid',
  students:'student_key,name,student_phone,guardian_phone',
  registrations:'id,student_key,month,class_label,source,mode,paid_amount,tuition,state',
  lms_jobs:'registration_id',
  roster_jobs:'registration_id,state,next_try,attempts,lease',
}
const originalWrites='state,next_try,attempts,lease,synced_at'
const editReads={...originalReads,
  registrations:originalReads.registrations+',notice_phone,paid_on',
  roster_jobs:originalReads.roster_jobs+',previous_entry',
}
const reads={...editReads,registrations:editReads.registrations+',external_paid'}
const writes=originalWrites+',previous_entry'
const trackedWrites=writes+',write_started'
const trackedReads={...reads,roster_jobs:reads.roster_jobs+',write_started'}

async function supportedWrites(db){
  const {rows:[row]}=await db.query(`SELECT EXISTS(SELECT 1 FROM pg_attribute
    WHERE attrelid=to_regclass('regular27.roster_jobs') AND attname='write_started'
      AND atttypid='boolean'::regtype AND NOT attisdropped) AS tracked`)
  return row.tracked?trackedWrites:writes
}

function guard(ok,reason='UNEXPECTED_ACCESS'){
  if(!ok)throw Error(reason)
}

async function requireSeed(db){
  const {rows:[schema]}=await db.query(`SELECT
    to_regclass('regular27.intake') IS NOT NULL AND
    to_regclass('regular27.discord_pauses') IS NOT NULL AND
    to_regclass('regular27.discord_reissues') IS NOT NULL AND
    to_regclass('regular27.admin_edits') IS NOT NULL AND
    (SELECT count(*)=2 FROM pg_attribute WHERE attrelid=to_regclass('regular27.registrations')
      AND attname IN ('notice_phone','edit_version') AND NOT attisdropped) AND
    EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('regular27.roster_jobs')
      AND attname='previous_entry' AND atttypid='jsonb'::regtype AND NOT attisdropped) AND
    to_regclass('regular27.confirmed_enrollments') IS NOT NULL AS ready`)
  guard(schema.ready,'SCHEMA_INCOMPLETE')
  const {rows}=await db.query(`SELECT 1 FROM regular27.intake WHERE singleton
    AND roster_imported_at IS NOT NULL AND length(btrim(roster_file))>0
    AND master_gid=0 AND january_gid>0`)
  guard(rows.length===1,'SCHEMA_INCOMPLETE')
}

async function install(db,password){
  guard(typeof password==='string'&&/^[A-Za-z0-9]{48,96}$/.test(password),'UNSAFE_SETUP')
  return automationTransaction(db,async()=>{
    await db.query("SET LOCAL lock_timeout='5s'")
    const {rows}=await db.query("SELECT 1 FROM pg_roles WHERE rolname='regular27_roster'")
    guard(!rows.length,'EXISTING_SCHEMA_OR_ROLE')
    await requireSeed(db)
    // Never replace an existing login, migrate the schema or repeat January's import.
    await db.query("SELECT set_config('regular27.init_password',$1,true) IS NOT NULL AS configured",[password])
    await db.query(`DO $role$
      BEGIN
        EXECUTE format('CREATE ROLE regular27_roster LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 5 PASSWORD %L',
          current_setting('regular27.init_password'));
      END $role$`)
    await db.query('GRANT USAGE ON SCHEMA regular27 TO regular27_roster')
    const allowed=await supportedWrites(db)
    for(const [table,columns] of Object.entries(allowed===trackedWrites?trackedReads:reads))
      await db.query(`GRANT SELECT(${columns}) ON regular27.${table} TO regular27_roster`)
    await db.query(`GRANT UPDATE(${allowed}) ON regular27.roster_jobs TO regular27_roster`)
    await assertScope(db)
  })
}

async function checkColumns(db,allowedReads,allowedWrites){
  const {rows:[role]}=await db.query(`SELECT r.oid FROM pg_roles r
    WHERE rolname='regular27_roster' AND rolcanlogin AND NOT rolinherit AND rolconnlimit=5
      AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
      AND NOT EXISTS (SELECT 1 FROM pg_auth_members WHERE member=r.oid OR roleid=r.oid)
      AND has_schema_privilege(r.oid,'regular27','USAGE')
      AND NOT has_schema_privilege(r.oid,'regular27','USAGE WITH GRANT OPTION')
      AND NOT has_database_privilege(r.oid,current_database(),'CREATE')
      AND NOT EXISTS (SELECT 1 FROM pg_namespace n WHERE has_schema_privilege(r.oid,n.oid,'CREATE')
        AND n.nspname !~ '^pg_')
      AND NOT EXISTS (SELECT 1 FROM pg_class s WHERE s.relkind='S'
        AND has_schema_privilege(r.oid,s.relnamespace,'USAGE')
        AND has_sequence_privilege(r.oid,s.oid,'USAGE,SELECT,UPDATE'))
      AND NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
        WHERE p.prosecdef AND n.nspname !~ '^pg_' AND n.nspname<>'information_schema'
          AND has_schema_privilege(r.oid,p.pronamespace,'USAGE') AND has_function_privilege(r.oid,p.oid,'EXECUTE'))`)
  guard(role)
  // Also reject broader permissions inherited through PUBLIC, including grants
  // on unrelated tables or a table-wide grant that would expose future columns.
  // Cast catalog names to text so node-postgres returns arrays, not name[] strings.
  const {rows}=await db.query(`SELECT n.nspname AS namespace,t.relname AS name,
      has_table_privilege($1::oid,t.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      OR has_any_column_privilege($1::oid,t.oid,'INSERT,REFERENCES,SELECT WITH GRANT OPTION,UPDATE WITH GRANT OPTION') AS broad,
      ARRAY(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid=t.oid AND a.attnum>0 AND NOT a.attisdropped
        AND has_column_privilege($1::oid,t.oid,a.attnum,'SELECT')) AS readable,
      ARRAY(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid=t.oid AND a.attnum>0 AND NOT a.attisdropped
        AND has_column_privilege($1::oid,t.oid,a.attnum,'UPDATE')) AS writable
    FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace
    WHERE t.relkind IN ('r','p','v','m','f') AND n.nspname NOT IN ('pg_catalog','information_schema')
      AND n.nspname !~ '^pg_' AND has_schema_privilege($1::oid,n.oid,'USAGE')`,[role.oid])
  const expected=new Map(Object.entries(allowedReads))
  for(const {namespace,name,broad,readable,writable} of rows){
    guard(!broad)
    if(!readable.length&&!writable.length)continue
    guard(namespace==='regular27'&&expected.has(name))
    guard(readable.sort().join(',')===expected.get(name).split(',').sort().join(','))
    guard(writable.sort().join(',')===(name==='roster_jobs'?allowedWrites.split(',').sort().join(','):''))
    expected.delete(name)
  }
  guard(expected.size===0)
  await requireSeed(db)
  return role.oid
}

async function assertScope(db){
  const allowed=await supportedWrites(db)
  await checkColumns(db,allowed===trackedWrites?trackedReads:reads,allowed)
}

async function upgradeWriteTracking(db){
  if(!(await db.query("SELECT 1 FROM pg_roles WHERE rolname='regular27_roster'")).rows.length)return
  const oid=await checkColumns(db,reads,writes)
  await db.query('GRANT SELECT(write_started),UPDATE(write_started) ON regular27.roster_jobs TO regular27_roster')
  guard(await checkColumns(db,trackedReads,trackedWrites)===oid)
}

// Called inside the 007 transaction. Never create/reset a login, repair other
// grants or silently adopt an existing role solely because its name matches.
async function upgradeRosterAccess(db){
  const {rows}=await db.query("SELECT 1 FROM pg_roles WHERE rolname='regular27_roster'")
  if(!rows.length)return
  const oid=await checkColumns(db,originalReads,originalWrites)
  await db.query('GRANT SELECT(notice_phone,paid_on) ON regular27.registrations TO regular27_roster')
  await db.query(`GRANT SELECT(previous_entry),UPDATE(previous_entry)
    ON regular27.roster_jobs TO regular27_roster`)
  guard(await checkColumns(db,editReads,writes)===oid)
}

async function upgradeExternalPaid(db){
  const {rows}=await db.query("SELECT 1 FROM pg_roles WHERE rolname='regular27_roster'")
  if(!rows.length)return
  const oid=await checkColumns(db,editReads,writes)
  await db.query('GRANT SELECT(external_paid) ON regular27.registrations TO regular27_roster')
  guard(await checkColumns(db,reads,writes)===oid)
}

module.exports={install,assertScope,upgradeRosterAccess,upgradeExternalPaid,upgradeWriteTracking}

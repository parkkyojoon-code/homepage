/* eslint-disable @typescript-eslint/no-require-imports -- Isolated Railway job. */
'use strict'
const {readFileSync}=require('node:fs')
const {randomUUID}=require('node:crypto')
const {resolve}=require('node:path')
const {makeOperon}=require('../../../.regular-build/lib/regular/operon.js')
const {adminBoard,confirmOnsite}=require('../../../.regular-build/lib/regular/ledger.js')
const {parseStudent}=require('../../../.regular-build/lib/regular/policy.js')

const sheetId='isolated-regular27-sms-check-only'
const dbName='regular27_link_check'
const studentKey='R27-990027'
const migrations=['001_initial','002_billing','003_lms','004_discord','005_welcome','006_recovery','007_admin_edits','008_manual_lms','009_external_paid']

// Reject even unrelated application schemas or tables. Do not drop, truncate,
// import production records or repair a partially initialized database here.
async function requireEmpty(db) {
  const {rows:[state]}=await db.query(`SELECT
    NOT EXISTS (SELECT FROM pg_catalog.pg_namespace
      WHERE nspname NOT IN ('public','information_schema','pg_catalog','pg_toast'))
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_class WHERE relnamespace='public'::regnamespace)
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_proc WHERE pronamespace='public'::regnamespace)
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_type WHERE typnamespace='public'::regnamespace)
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_extension WHERE extname<>'plpgsql') AS empty`)
  if (state?.empty!==true) throw Error('LINK_CHECK_NOT_EMPTY')
}

function validated(contact,synthetic) {
  let student
  try {
    student=parseStudent(contact)
    if (student.guardianPhone || (synthetic && !/^0100000\d{4}$/.test(student.studentPhone)))
      throw Error()
  } catch { throw Error('LINK_CHECK_CONTACT') }
  return student
}

async function initialize(db,synthetic) {
  const offer=makeOperon({
    onlineTuition:10000,offlineTuition:10000,textbookFee:1000,lectureId:'10',lessonId:'20',
    offlineLectureIds:['10'],classes:[{classId:'linktest',campus:'검수 전용',schedule:'디스코드 연결'}],
  },{tenantId:'qa-only',lectures:[{id:'10',name:'검수 전용',opened:true,lessons:[{id:'20',name:'검수 차시'}]}]},true)

  await requireEmpty(db)
  await db.query('BEGIN')
  try {
    for (const file of migrations) {
      const sql=readFileSync(resolve(__dirname,'../../../db/regular',file+'.sql'),'utf8')
      if (synthetic) await db.exec(sql)
      else await db.query(sql)
    }
    await db.query("ALTER TABLE regular27.students ADD CHECK (student_key='R27-990027')")
    await db.query('CREATE UNIQUE INDEX link_check_single_registration ON regular27.registrations ((true))')
    await db.query(`UPDATE regular27.intake SET offer=$1,roster_file=$2,
      roster_imported_at=now(),next_number=990027 WHERE singleton`,[JSON.stringify(offer),sheetId])
    await db.query('COMMIT')
  } catch {
    await db.query('ROLLBACK')
    throw Error('LINK_CHECK_SCHEMA')
  }
}

async function register(db,student) {
  const {rows:[empty]}=await db.query(`SELECT 1 FROM regular27.intake
    WHERE singleton AND roster_file=$1 AND roster_imported_at IS NOT NULL AND next_number=990027
    AND NOT EXISTS (SELECT FROM regular27.students)
    AND NOT EXISTS (SELECT FROM regular27.registrations)
    AND NOT EXISTS (SELECT FROM regular27.bills)`,[sheetId])
  if (!empty) throw Error('LINK_CHECK_NOT_EMPTY')
  // confirmOnsite manages its own transaction. Its roster and LMS jobs remain
  // local in this disposable DB. No provider, real Sheets or billing is used.
  try {
    const {classes}=await adminBoard(db)
    if (classes.length!==1) throw Error()
    const {registration}=await confirmOnsite(db,randomUUID(),{
      student,classId:classes[0].classId,checkedBy:'검수 담당자',
      evidence:{kind:'roster',reference:'외부 수납 없는 문자·연결 검수'},
    })
    const {rows:[check]}=await db.query(`SELECT
      (SELECT count(*) FROM regular27.students)=1
      AND (SELECT count(*) FROM regular27.registrations)=1
      AND EXISTS (SELECT FROM regular27.discord_eligible WHERE registration_id=$1 AND student_key=$2)
      AND NOT EXISTS (SELECT FROM regular27.bills)
      AND NOT EXISTS (SELECT FROM regular27.discord_links)
      AND NOT EXISTS (SELECT FROM regular27.welcome_messages) AS ready`,[registration.id,studentKey])
    if (registration.studentKey!==studentKey || registration.paid!==false || check?.ready!==true)
      throw Error()
    return {registrationId:registration.id,studentKey}
  } catch { throw Error('LINK_CHECK_REGISTRATION') }
}

async function requireSocket(db) {
  const {rows:[target]}=await db.query(`SELECT pg_catalog.current_database() AS db,
    pg_catalog.inet_server_addr() AS server, pg_catalog.inet_client_addr() AS client,
    pg_catalog.current_setting('listen_addresses') AS listeners`)
  if (target?.db!==dbName || target.server!==null || target.client!==null || target.listeners!=='')
    throw Error('LINK_CHECK_TARGET')
}

async function seed(db,contact) {
  await requireSocket(db)
  return register(db,validated(contact,false))
}

// A fresh deployment must be able to reject an expired link before the
// operator prepares a contact. Never import or issue a registration at boot.
async function bootstrap() {
  const {Client}=require('pg')
  const db=new Client({host:'/tmp',port:5432,user:'postgres',database:dbName,ssl:false,connectionTimeoutMillis:5000})
  await db.connect()
  try {
    await requireSocket(db)
    await initialize(db,false)
  } finally { await db.end() }
}
if (require.main===module) bootstrap().catch(()=>{console.error('LINK_CHECK_SCHEMA_FAILED');process.exitCode=1})

// This path cannot run on a real PostgreSQL client. PGlite is test-only and
// deliberately absent from the deployed image.
async function seedForTest(db,contact,prepared=false) {
  const {PGlite}=await import('@electric-sql/pglite')
  if (!(db instanceof PGlite || db instanceof require('@electric-sql/pglite').PGlite) || db.dataDir)
    throw Error('LINK_CHECK_TARGET')
  const student=contact===undefined?null:validated(contact,true)
  if (!prepared) await initialize(db,true)
  if (student) return register(db,student)
}

module.exports={dbName,sheetId,seed,seedForTest}

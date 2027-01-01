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

async function initialize(db,contact,synthetic) {
  let student
  try {
    student=parseStudent(contact)
    if (student.guardianPhone || (synthetic && !/^0100000\d{4}$/.test(student.studentPhone)))
      throw Error()
  } catch { throw Error('LINK_CHECK_CONTACT') }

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
    await db.query(`UPDATE regular27.intake SET offer=$1,roster_file=$2,
      roster_imported_at=now(),next_number=990027 WHERE singleton`,[JSON.stringify(offer),sheetId])
    await db.query('COMMIT')
  } catch {
    await db.query('ROLLBACK')
    throw Error('LINK_CHECK_SCHEMA')
  }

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

async function seed(db,contact) {
  const {rows:[target]}=await db.query(`SELECT pg_catalog.current_database() AS db,
    pg_catalog.inet_server_addr() AS server, pg_catalog.inet_client_addr() AS client,
    pg_catalog.current_setting('listen_addresses') AS listeners`)
  if (target?.db!==dbName || target.server!==null || target.client!==null || target.listeners!=='')
    throw Error('LINK_CHECK_TARGET')
  return initialize(db,contact,false)
}

// This path cannot run on a real PostgreSQL client. PGlite is test-only and
// deliberately absent from the deployed image.
async function seedForTest(db,contact) {
  const {PGlite}=await import('@electric-sql/pglite')
  if (!(db instanceof PGlite || db instanceof require('@electric-sql/pglite').PGlite) || db.dataDir)
    throw Error('LINK_CHECK_TARGET')
  return initialize(db,contact,true)
}

module.exports={dbName,sheetId,seed,seedForTest}

import {randomUUID} from 'node:crypto'
import {automationTransaction as transaction} from '../daechion/automation-store'
import type {LedgerClient} from '../daechion/ledger'
import type {SheetsApi} from '../daechion/sheets-publisher'
import {checkRosterHeaders,januaryRoster,publishRoster,RosterSourceVisible,type RosterEntry,type RosterTarget} from './sheets'

export async function seedJanuary(db:LedgerClient,api:SheetsApi,target:RosterTarget) {
  const entries=await januaryRoster(api,target)
  return transaction(db,()=>insertJanuary(db,entries,target))
}

// Called inside the seed transaction or the atomic first-time installation.
export async function insertJanuary(db:LedgerClient,entries:Awaited<ReturnType<typeof januaryRoster>>,target:RosterTarget) {
  if(entries.length!==7 || entries.some((entry,index)=>entry.studentKey!=='R27-00'+(index+1)))
    throw new Error('INVALID_INITIAL_ROSTER')
  const existing=await db.query('SELECT roster_imported_at FROM regular27.intake WHERE singleton FOR UPDATE')
  if(existing.rows.length!==1||existing.rows[0].roster_imported_at ||
     (await db.query('SELECT 1 FROM regular27.students LIMIT 1')).rows.length)
    throw new Error('INITIAL_ROSTER_ALREADY_IMPORTED')
  for(const entry of entries){
    await db.query(`INSERT INTO regular27.students(student_key,name,student_phone,guardian_phone,preexisting)
      VALUES ($1,$2,$3,$4,true)`,[entry.studentKey,entry.name,entry.studentPhone,entry.guardianPhone])
  }
  await db.query('UPDATE regular27.intake SET roster_imported_at=now(),roster_file=$1,master_gid=$2,january_gid=$3 WHERE singleton',
    [target.spreadsheetId,target.masterGid,target.monthGid])
  return {imported:entries.length,missingStudentPhone:entries.filter(e=>!e.studentPhone).length}
}

type Job=RosterEntry & {attempts:number;previousEntry:RosterEntry|null;writeStarted:boolean}
type Targets=Record<string,RosterTarget>
export function rosterTargets(spreadsheetId:string, raw:string):Targets {
  let map:unknown
  try {map=JSON.parse(raw)} catch {throw Error('INVALID_ROSTER_TARGETS')}
  if(!/^[\w-]{20,200}$/.test(spreadsheetId)||!map||Array.isArray(map)||typeof map!=='object')
    throw Error('INVALID_ROSTER_TARGETS')
  const result:Targets={}
  const used=new Set([0])
  for(const [month,gid] of Object.entries(map)) {
    if(!/^2027-(0[1-9]|1[0-2])$/.test(month)||!Number.isSafeInteger(gid)||gid<=0||gid>2147483647||used.has(gid))
      throw Error('INVALID_ROSTER_TARGETS')
    used.add(gid)
    result[month]={spreadsheetId,masterGid:0,monthGid:gid}
  }
  if(!result['2027-01'])throw Error('INVALID_ROSTER_TARGETS')
  return result
}

async function requireTargets(db:LedgerClient,targets:Targets) {
  const {rows:[cfg]}=await db.query('SELECT roster_file,master_gid,january_gid FROM regular27.intake WHERE singleton AND roster_imported_at IS NOT NULL')
  if(!cfg || !targets['2027-01'] || cfg.january_gid!==targets['2027-01'].monthGid ||
     Object.values(targets).some(t=>t.spreadsheetId!==cfg.roster_file || t.masterGid!==cfg.master_gid))
    throw Error('ROSTER_FILE_MISMATCH')
}

export async function missingRosterMonths(db:LedgerClient,targets:Targets) {
  const {rows}=await db.query(`SELECT DISTINCT r.month FROM regular27.roster_jobs j
    JOIN regular27.registrations r ON r.id=j.registration_id
    WHERE j.state='pending' AND r.state='confirmed' AND NOT(r.month=ANY($1::text[]))
    ORDER BY r.month`,[Object.keys(targets)])
  return rows.map(r=>String(r.month))
}

export async function checkRoster(db:LedgerClient,api:SheetsApi,targets:Targets) {
  await requireTargets(db,targets)
  const months=Object.keys(targets).sort()
  const missingMonths=await missingRosterMonths(db,targets)
  for(const month of months)await checkRosterHeaders(api,targets[month],month)
  return {roster:missingMonths.length?'missing-month':'checked',months,missingMonths}
}

// A lease survives a process crash. The next worker checks both tabs and the
// original registration marker before attempting any write.
export async function syncOne(db:LedgerClient,api:SheetsApi,targets:Targets) {
  await requireTargets(db,targets)
  const lease=randomUUID()
  const {rows:[job]}=await db.query<Job & Record<string,unknown>>(`
    WITH next_job AS (
      SELECT j.registration_id FROM regular27.roster_jobs j
        JOIN regular27.registrations r ON r.id=j.registration_id
      WHERE j.state='pending' AND next_try<=now() AND r.state='confirmed' AND r.month=ANY($2::text[])
      ORDER BY next_try,registration_id LIMIT 1 FOR UPDATE OF j SKIP LOCKED
    ), claimed AS (
      UPDATE regular27.roster_jobs j SET attempts=j.attempts+1,lease=$1,next_try=now()+interval '3 minutes'
      FROM next_job n WHERE n.registration_id=j.registration_id RETURNING j.registration_id,j.attempts,j.previous_entry,j.write_started
    )
    SELECT r.id,r.student_key AS "studentKey",s.name AS "studentName",s.student_phone AS "studentPhone",
      s.guardian_phone AS "guardianPhone",r.month,r.class_label AS "classLabel",r.source,r.mode,
      (r.paid_amount IS NOT NULL OR r.external_paid) AS paid,r.tuition,c.attempts,c.previous_entry AS "previousEntry",
      r.notice_phone AS "noticePhone",r.paid_amount AS "paidAmount",r.paid_on::text AS "paidOn",c.write_started AS "writeStarted",
      EXISTS(SELECT 1 FROM regular27.lms_jobs l WHERE l.registration_id=r.id) AS "managedLms"
    FROM claimed c JOIN regular27.registrations r ON r.id=c.registration_id
    JOIN regular27.students s ON s.student_key=r.student_key`,[lease,Object.keys(targets)])
  if(!job)return (await missingRosterMonths(db,targets)).length?'missing-month':'empty'
  let state:'pending'|'review'|'synced'
  try{
    const target=targets[job.month]
    state=target ? await publishRoster(api,target,job,job.previousEntry,async()=>{
      // Persist before crossing the network. A lost POST response, a crash or
      // subsequent GET failure must never look like a read-only failure.
      const reserved=await db.query(`UPDATE regular27.roster_jobs SET write_started=true
        WHERE registration_id=$1 AND lease=$2 AND state='pending' AND next_try>clock_timestamp()
        RETURNING registration_id`,[job.id,lease])
      if(!reserved.rows.length)throw Error('ROSTER_LEASE_EXPIRED')
      job.writeStarted=true
    }) : 'review'
  }catch(error){
    // A visible source is a file-wide pause. Keep clean jobs on the normal
    // backoff schedule. Never auto-release a row with an ambiguous prior POST.
    if(error instanceof RosterSourceVisible) state=job.writeStarted===false?'pending':'review'
    else state=job.attempts<5?'pending':'review'
  }
  const saved=await db.query(`UPDATE regular27.roster_jobs SET state=$3,lease=NULL,
      write_started=CASE WHEN $3='synced' THEN false ELSE write_started END,
      previous_entry=CASE WHEN $3='synced' THEN NULL ELSE previous_entry END,
      synced_at=CASE WHEN $3='synced' THEN now() ELSE NULL END,
      next_try=now()+interval '1 minute'*least(attempts,5)
    WHERE registration_id=$1 AND lease=$2 AND state='pending' RETURNING state`,[job.id,lease,state])
  return saved.rows.length ? state : 'stale'
}

// Explicitly recheck one reviewed projection, never repeat payment, enrollment or notification.
export async function requeueReview(db:LedgerClient,studentKey:string) {
  if(!/^R27-\d{3,10}$/.test(studentKey)) throw Error('INVALID_STUDENT_KEY')
  const {rows}=await db.query(`UPDATE regular27.roster_jobs j SET state='pending',attempts=0,next_try=now()
    FROM regular27.registrations r WHERE j.registration_id=r.id AND r.student_key=$1
    AND r.state='confirmed' AND j.state='review' RETURNING j.registration_id`,[studentKey])
  return {requeued:rows.length}
}

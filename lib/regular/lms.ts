import { createHash,randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { LedgerClient } from '../daechion/ledger'
import { DaechionError, type StudentPort, type DaechionEnrollment, type StudentInput } from '../daechion/client'
import { firstLessonTarget, type FirstLessonAccessInput, type FirstLessonAccessResult,
  type LessonCourse } from '../daechion/first-lesson'
import type { PaymentProvider } from '../daechion/payssam'
import { frozenJob } from './billing'
import { decidePayment } from './payment'
import { parseStudent,parseWeb,type WebQuote } from './policy'
import { isExtraProductId,operonId,regularProductPattern } from './public'
import { canSelectLessons, pinnedTargets, regularStudentTag, type lmsIssues } from './lms-store'
import { checkRegularLogin, RegularIdentityError, resolveRegularStudent } from './lms-identity'

type Course=Omit<LessonCourse,'weeklyLectures'> & {weeklyLectures:{id:number;name:string}[]}
interface Ports {
  tenantId:string
  tagsEnabled?:boolean
  payment:PaymentProvider
  api:StudentPort & {
    me():Promise<{tenantId:string|number}>
    lectures(targetIds:readonly number[]):Promise<Course[]>
    enroll(lectureId:number,studentId:number):Promise<DaechionEnrollment>
  }
  access:{
    isAvailable():boolean
    refreshSession():Promise<{refreshed:true}>
    ensureRegularTag?(input:{
      studentId:number;studentName:string;studentPhone:string;tag:string;beforeWrite():Promise<void>
    }):Promise<{studentId:number;tag:string;verified:true}>
    ensureFirstLessonAccess(input:FirstLessonAccessInput):Promise<FirstLessonAccessResult>
    ensureContentAccess(input:{
      lectureId:number;studentId:number;studentName:string;studentPhone:string
      weeklyLectureIds:number[];verifyFirstVideo:true;beforeWrite():Promise<void>
    }):Promise<FirstLessonAccessResult>
  }
}

const scopeSchema=z.union([
  z.strictObject({studentKey:z.string().regex(/^R27-[0-9]{3,10}$/),registrationId:z.uuidv4()}),
  z.strictObject({from:z.iso.datetime({offset:true})}),
])
type Scope=z.infer<typeof scopeSchema>
type Issue=keyof typeof lmsIssues
type Row=Record<string,unknown>
type Outcome='empty'|'pending'|'done'|'manual'|'review'|'stale'
class Halt extends Error {
  constructor(readonly issue:Issue,readonly retry=false) { super(issue) }
}
class Stale extends Error {}
const current="registration_id=$1 AND lease=$2 AND state='running' AND lease_until>now()"
const extend="lease_until=now()+interval '10 minutes'"

async function claim(db:LedgerClient,scope:Scope,includeTags:boolean,guard:boolean) {
  const lease=randomUUID()
  // A linked login is pinned to its numeric ID. Recheck it on every retry.
  // Never replay an uncertain creation, enrollment or browser write.
  const {rows:[job]}=await db.query(`WITH candidate AS (
    SELECT l.registration_id FROM regular27.lms_jobs l JOIN regular27.registrations r ON r.id=l.registration_id
    WHERE r.state='confirmed' AND ((l.state='pending' AND l.next_try<=now()) OR
      (l.state='running' AND l.lease_until<=now()) OR
      (l.state='review' AND l.attempts>=5 AND l.next_try<=now()
       AND l.issue IN ('auth','catalog','payment_read','lookup','busy')
       AND ((NOT l.creation_attempted AND l.student_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM regular27.lms_grants g
         WHERE g.registration_id=l.registration_id AND (g.state<>'pending' OR g.lesson_ids IS NOT NULL)))
       ${guard ? `OR (l.student_id IS NOT NULL
         AND (r.source='onsite' OR r.confirmed_at>now()-interval '24 hours')
         AND NOT EXISTS (SELECT FROM regular27.lms_grants g WHERE g.registration_id=l.registration_id
           AND NOT (g.state='done' OR (g.state='pending' AND g.lesson_ids IS NULL)
             OR (g.state='enrolled' AND g.first_lesson_id IS NULL))))` : ''})))
      AND ((r.student_key=$1 AND r.id=$2::uuid) OR r.confirmed_at>=$3::timestamptz)
      ${guard ? `AND (r.source='web' OR EXISTS(SELECT FROM regular27.lms_guard g
          WHERE g.registration_id=l.registration_id AND g.reason IS NULL))` : ''}
    ORDER BY l.next_try,l.registration_id LIMIT 1 FOR UPDATE OF l SKIP LOCKED)
    UPDATE regular27.lms_jobs l SET state='running',lease=$4,${extend},attempts=attempts+1,
      issue=CASE WHEN l.attempts>=5 THEN l.issue END
    FROM candidate c WHERE c.registration_id=l.registration_id
    RETURNING l.registration_id,l.tenant_id,l.manual_access,l.student_id,l.creation_attempted,
      l.attempts${includeTags?',l.tag_state':''}`,
    ['studentKey' in scope ? scope.studentKey : null,'registrationId' in scope ? scope.registrationId : null,
      'from' in scope ? scope.from : null,lease])
  if (!job) return null
  const args=[String(job.registration_id),lease]
  async function update(fields:string,...params:unknown[]) {
    const result=await db.query(`UPDATE regular27.lms_jobs SET ${fields} WHERE ${current}
      RETURNING registration_id`,[...args,...params])
    if (!result.rows.length) throw new Stale()
  }
  async function evidence() {
    const {rows:[row]}=await db.query(`SELECT r.*,s.name,s.student_phone,s.guardian_phone,s.preexisting,
      ${guard ? '(SELECT binding FROM regular27.lms_guard g WHERE g.registration_id=r.id) AS lms_binding,' : ''}
      b.account,b.bill_id,b.reserved_at,b.paid_at,b.phase,
      EXISTS(SELECT 1 FROM regular27.requests a WHERE a.registration_id=r.id AND a.source=r.source) AS has_request
      FROM regular27.registrations r JOIN regular27.students s USING(student_key)
      LEFT JOIN regular27.bills b ON b.registration_id=r.id
      WHERE r.id=$1 AND EXISTS(SELECT 1 FROM regular27.lms_jobs WHERE ${current})
        ${guard ? `AND (r.source='web' OR EXISTS(SELECT FROM regular27.lms_guard g
          WHERE g.registration_id=r.id AND g.reason IS NULL))` : ''}`,args)
    if (!row) throw new Stale()
    if(row.source==='web' && row.edit_version){
      const {rows}=await db.query(`SELECT 1 FROM regular27.admin_edits a WHERE a.registration_id=$1 AND a.version=$2
        AND a.new_data->'student'=$3::jsonb`,[row.id,row.edit_version,JSON.stringify({
        name:row.name,studentPhone:row.student_phone,guardianPhone:row.guardian_phone})])
      if(!rows.length)throw new Halt('identity')
    }
    return row
  }
  async function advance(lectureId:number,prior:string,state:string,ids:number[],studentId:number,video?:boolean) {
    const saveVideo=state==='done' && typeof video==='boolean'
    const result=await db.query(`UPDATE regular27.lms_grants g SET state=$5,lesson_ids=$6::jsonb,
      verified_at=CASE WHEN $5='done' THEN now() END${saveVideo?',first_video_verified=$8':''}
      WHERE g.registration_id=$1 AND g.lecture_id=$3 AND g.state=$4
        AND (g.lesson_ids IS NULL OR g.lesson_ids=$6::jsonb)
        AND EXISTS(SELECT 1 FROM regular27.lms_jobs WHERE ${current} AND student_id=$7)
        ${guard ? `AND ($5 NOT IN ('writing','applying') OR NOT EXISTS (SELECT FROM regular27.lms_guard u
          WHERE u.registration_id=$1 AND u.reason IS NOT NULL))` : ''}
      RETURNING lecture_id`,[...args,lectureId,prior,state,JSON.stringify(ids),studentId,...(saveVideo?[video]:[])])
    if (!result.rows.length) {
      // A replaced lease belongs to the new worker. A mismatch under our
      // own lease is an inconsistent grant and must not loop indefinitely.
      await evidence()
      throw new Halt('unconfirmed')
    }
  }
  return {job,args,update,evidence,advance,guard}
}
type Claim=NonNullable<Awaited<ReturnType<typeof claim>>>

async function reserveCreation(db:LedgerClient,work:Claim) {
  const {rows}=await db.query(`UPDATE regular27.lms_jobs SET creation_attempted=true,${extend}
    WHERE ${current} AND student_id IS NULL AND NOT creation_attempted
      ${work.guard ? `AND NOT EXISTS (SELECT FROM regular27.lms_guard g
        WHERE g.registration_id=$1 AND g.reason IS NOT NULL)` : ''}
    RETURNING registration_id`,work.args)
  if (rows.length!==1) throw new Stale()
}

async function checkEvidence(row:Row,payment:PaymentProvider) {
  if (row.state!=='confirmed' || row.preexisting || !row.has_request) throw new Halt('payment')
  if (row.source==='onsite') {
    const proof=row.evidence as {kind?:string;reference?:string}|null
    // An on-site conversion can retain a previous web application. Do not use
    // that receipt as proof for a different course, even in account-only mode.
    const prior=row.web_quote as {productId?:string;section?:unknown}|null
    const section=row.section as {mode?:string;productId?:string}|null
    if (prior && (prior.productId!==(section?.productId ?? operonId) ||
        !isDeepStrictEqual(prior.section,section))) throw new Halt('course')
    if ((row.mode!=='offline' && row.mode!=='online') || section?.mode!==row.mode ||
        row.bill_id || !row.checked_by || !proof?.reference ||
        !['roster','receipt','external'].includes(proof.kind ?? '')) throw new Halt('payment')
    return
  }
  // After an audited edit the LMS follows the corrected identity. The original
  // quote and provider receipt still authorize the original price and course.
  const original=(row.web_quote as {student?:{name:string;studentPhone:string;guardianPhone:string|null}})?.student
  const evidence=row.edit_version && original ? {...row,name:original.name,student_phone:original.studentPhone,
    guardian_phone:original.guardianPhone} : row
  const bill=frozenJob(evidence,String(row.bill_id))
  if (row.source!=='web' || row.phase!=='paid' || !row.paid_at || row.account!==payment.accountId ||
      !bill || bill.amountWon!==row.paid_amount) throw new Halt('payment')
  const observation=await payment.read(bill.billId).catch(()=>{throw new Halt('payment_read',true)})
  const decision=decidePayment(observation,{bill_id:bill.billId,total:bill.amountWon,reserved_at:row.reserved_at},Date.now())
  if (decision.state==='retry') throw new Halt('payment_read',true)
  if (decision.state!=='paid' || Date.parse(decision.approvedAt)!==new Date(row.paid_at as string).getTime())
    throw new Halt('payment')
}

// Coordinate with Process 2 in the same PostgreSQL database. Keep the session
// lock only while resolving a login, never a transaction across network I/O.
class UnlockFailure extends Error {}
async function withPhones<T>(db:LedgerClient,student:StudentInput,fn:()=>Promise<T>) {
  const held:string[]=[]
  try {
    for (const phone of [student.studentPhone,...(student.guardianPhone?[student.guardianPhone]:[])].sort()) {
      const {rows:[lock]}=await db.query('SELECT pg_try_advisory_lock(61131,hashtext($1)) AS ok',[phone])
      if (!lock.ok) throw new Halt('busy',true)
      held.push(phone)
      for (const table of ['daechion_orders.phone_claims','daechion_automation.identity_phone_claims']) {
        if ((await db.query('SELECT to_regclass($1) IS NOT NULL AS present',[table])).rows[0].present &&
            (await db.query(`SELECT 1 FROM ${table} WHERE phone=$1`,[phone])).rows.length)
          throw new Halt('busy',true)
      }
    }
    return await fn()
  } finally {
    for (const phone of held.reverse()) {
      const result=await db.query('SELECT pg_advisory_unlock(61131,hashtext($1)) AS ok',[phone])
        .catch(()=>{throw new UnlockFailure()})
      if (!result.rows[0]?.ok) throw new UnlockFailure()
    }
  }
}

function sameIds(ids:number[],actual:number[]) {
  return Array.isArray(actual) && actual.length===ids.length && new Set(actual).size===ids.length &&
    ids.every(id=>actual.includes(id))
}

function selectLessons(courses:Course[],lectureId:number,firstLessonId:number|null) {
  const course=courses.find(c=>c.id===lectureId)
  if (!course?.opened) throw new Halt('course')
  try {firstLessonTarget(courses,lectureId,firstLessonId ? [firstLessonId] : [])}
  catch {throw new Halt('lesson')}
  if (!canSelectLessons(course.weeklyLectures,firstLessonId!==null)) throw new Halt('lesson')
  return firstLessonId ? [firstLessonId] : course.weeklyLectures.map(week=>week.id)
}

type ReadonlyCatalog={tenantId:string;api:Pick<Ports['api'],'me'|'lectures'|'students'|'student'>}
type CheckIssue='tenant'|'course'|'lesson'|'catalog'|'legacy'|'quote'|'identity'|'lookup'
async function verifyOffer(row:Row,ports:ReadonlyCatalog):Promise<CheckIssue|null> {
  if (row.held) return 'legacy'
  if (!row.offered || !frozenJob(row,'80000000000000000000')) return 'quote'
  const q=row.web_quote as WebQuote
  const original=parseWeb({student:q.student,classId:q.classId,payerPhone:q.payerPhone,noticePhone:q.noticePhone})
  const request=['web',q.snapshot,original,...(isExtraProductId(q.productId)?[q.productId]:[])]
  if (row.web_request!==createHash('sha256').update(JSON.stringify(request)).digest('hex')) return 'quote'
  let pinned
  try {pinned=pinnedTargets(row.section)} catch {return 'course'}
  if (pinned.tenantId!==ports.tenantId) return 'tenant'
  try {
    if (String((await ports.api.me()).tenantId)!==pinned.tenantId) return 'tenant'
    const courses=await ports.api.lectures(pinned.targets.map(t=>t.lectureId))
    for (const target of pinned.targets) selectLessons(courses,target.lectureId,target.firstLessonId)
    const {name,studentPhone,guardianPhone}=original.student
    await checkRegularLogin(ports.api,{name,studentPhone,...(guardianPhone ? {guardianPhone} : {})})
    return null
  } catch(error) {
    if (error instanceof RegularIdentityError) return error.code==='lookup' ? 'lookup' : 'identity'
    if (error instanceof Halt && (error.issue==='course' || error.issue==='lesson')) return error.issue
    if (error instanceof DaechionError && ['ambiguous_lecture','invalid_lecture'].includes(error.code)) return 'lesson'
    return 'catalog'
  }
}

// Only this worker has the Daechion API credential. Check the pinned order
// on a short lease. Do not hold any DB lock during external reads. Any edit
// to the original request, quote, class or identity invalidates the approval.
export async function checkWaitingLms(db:LedgerClient,ports:ReadonlyCatalog,scope:Scope) {
  const target=scopeSchema.parse(scope)
  const lease=randomUUID()
  const {rows:[row]}=await db.query(`WITH candidate AS (
    SELECT r.*,s.name,s.student_phone,s.guardian_phone,s.preexisting,i.binding,i.held,i.offered,i.web_request,
      EXISTS(SELECT FROM regular27.requests a WHERE a.registration_id=r.id AND a.source='web') AS has_request
    FROM regular27.registrations r JOIN regular27.students s USING(student_key)
    JOIN regular27.lms_bill_input i ON i.registration_id=r.id
    LEFT JOIN regular27.lms_bill_checks c ON c.registration_id=r.id
    WHERE r.source='web' AND r.state='waiting' AND r.web_quote->>'productId' ~ $1
      AND ((r.student_key=$2 AND r.id=$3::uuid) OR r.created_at>=$4::timestamptz)
      AND (c.registration_id IS NULL OR c.next_try<=now() OR c.binding<>i.binding
        OR (c.state='ready' AND i.held) OR (c.state='review' AND c.issue='legacy' AND NOT i.held))
      AND NOT EXISTS(SELECT FROM regular27.bills b WHERE b.registration_id=r.id)
    ORDER BY c.next_try NULLS FIRST,r.created_at,r.id LIMIT 1
  ), reserved AS (
    INSERT INTO regular27.lms_bill_checks AS c(registration_id,binding,state,checked_at,next_try,lease)
      SELECT id,binding,'checking',now(),now()+interval '90 seconds',$5 FROM candidate
    ON CONFLICT (registration_id) DO UPDATE SET binding=excluded.binding,state='checking',
      checked_at=excluded.checked_at,next_try=excluded.next_try,lease=excluded.lease
      WHERE c.next_try<=now() OR c.binding<>excluded.binding
        OR (c.state='ready' AND (SELECT held FROM candidate))
        OR (c.state='review' AND c.issue='legacy' AND NOT (SELECT held FROM candidate))
    RETURNING registration_id
  ) SELECT candidate.* FROM candidate JOIN reserved ON registration_id=id`,
  [regularProductPattern,'studentKey' in target ? target.studentKey : null,
    'registrationId' in target ? target.registrationId : null,'from' in target ? target.from : null,lease])
  if (!row) return 'empty'
  const issue=await verifyOffer(row,ports)
  const result=await db.query(`UPDATE regular27.lms_bill_checks AS c SET
    state=CASE WHEN $3::text IS NULL THEN 'ready' ELSE 'review' END,
    issue=$3,issue_since=CASE WHEN $3 IS NOT NULL THEN
      CASE WHEN c.issue=$3 THEN c.issue_since ELSE now() END END, lease=NULL,
    next_try=CASE WHEN $3 IS NULL THEN c.checked_at+interval '100 seconds'
                  WHEN $3='catalog' THEN now()+interval '30 seconds' ELSE now()+interval '2 minutes' END
    FROM regular27.lms_bill_input i
    WHERE c.registration_id=$1 AND c.lease=$2 AND i.registration_id=c.registration_id
      AND c.binding=i.binding AND c.next_try>now() RETURNING c.state`,[row.id,lease,issue])
  return result.rows.length ? (issue ? 'review' : 'ready') : 'stale'
}

async function checkLogin(api:Ports['api'],contact:StudentInput,knownId:number) {
  try {
    const {student}=await resolveRegularStudent(api,contact,{
      knownId,creationAttempted:true,async beforeCreate(){throw new Halt('binding')},
    })
    return student.name
  } catch (error) {
    if (error instanceof RegularIdentityError) throw new Halt(error.code,error.code==='lookup')
    throw error
  }
}

async function runJob(db:LedgerClient,ports:Ports,work:Claim) {
  const {api,access,payment}=ports
  const {job,args,update,evidence,advance}=work
  const row=await evidence()
  const recheck=async()=>{
    if (!isDeepStrictEqual(row,await evidence())) throw new Halt('payment')
    await checkEvidence(row,payment)
    await update(extend)
  }
  await checkEvidence(row,payment)
  const {tenantId,targets:configured}=pinnedTargets(row.section)
  if (tenantId!==ports.tenantId || tenantId!==job.tenant_id) throw new Halt('tenant')
  const manual=job.manual_access===true
  if(manual && row.source!=='onsite') throw new Halt('payment')
  const targets=manual ? [] : configured
  const {rows:grants}=await db.query(`SELECT lecture_id,first_lesson_id,state,lesson_ids
    FROM regular27.lms_grants WHERE registration_id=$1`,[args[0]])
  if (!configured.length || grants.length!==targets.length) throw new Halt('course')
  for (const target of targets) {
    const grant=grants.find(g=>Number(g.lecture_id)===target.lectureId)
    if (!grant || (grant.first_lesson_id===null ? null : Number(grant.first_lesson_id))!==target.firstLessonId)
      throw new Halt('course')
    // Only classroom registrations have an independently confirmed enrollment
    // before the browser stage. Never resume an indeterminate browser write.
    const readyForAccess=target.firstLessonId===null && grant.state==='enrolled'
    if ((!readyForAccess && !['pending','done'].includes(String(grant.state))) ||
        (grant.state!=='pending' && !job.student_id))
      throw new Halt('unconfirmed')
  }
  const catalog=async()=>{
    const me=await api.me().catch(()=>{throw new Halt('auth',true)})
    if (String(me.tenantId)!==tenantId) throw new Halt('tenant')
    // Account-only approval still requires a verified tenant. Do not look up
    // courses, refresh an administrator session, enroll, or change permissions.
    if (manual) return []
    return api.lectures(targets.map(t=>t.lectureId)).catch(error=>{
      if (error instanceof DaechionError && ['ambiguous_lecture','invalid_lecture'].includes(error.code))
        throw new Halt('lesson')
      throw new Halt('catalog',true)
    })
  }
  const courses=await catalog()
  const plans=targets.map(({lectureId,firstLessonId})=>{
    const ids=selectLessons(courses,lectureId,firstLessonId)
    const grant=grants.find(g=>Number(g.lecture_id)===lectureId)!
    if (grant.lesson_ids && !sameIds(ids,grant.lesson_ids as number[])) throw new Halt('lesson')
    // Preserve the enrollment response order across a classroom access retry.
    // The picker accepts a set, while the database fence compares JSON arrays.
    return {lectureId,firstLessonId,ids:(grant.lesson_ids as number[]|null) ?? ids,state:String(grant.state)}
  })
  if (!manual) {
    if (!access.isAvailable()) throw new Halt('auth',true)
    try {
      if (!(await access.refreshSession()).refreshed) throw new Halt('auth',true)
    } catch (error) {
      throw new Halt(error instanceof Error && error.message==='CONTENT_SESSION_BUSY'?'busy':'auth',true)
    }
  }
  const contact=parseStudent({name:row.name,studentPhone:row.student_phone,guardianPhone:row.guardian_phone})
  const input:StudentInput={name:contact.name,studentPhone:contact.studentPhone,
    ...(contact.guardianPhone ? {guardianPhone:contact.guardianPhone} : {})}
  const profile=await withPhones(db,input,async()=>{
    let blocked:unknown
    try {
      // The resolver performs a second lookup after reserving creation. Guard
      // the POST itself as well, even if that lookup was unusually slow.
      const {student,created}=await resolveRegularStudent({
        students:(phone,name)=>api.students(phone,name),student:id=>api.student(id),
        async createStudent(data) {
          try {
            await recheck()
            await reserveCreation(db,work)
          } catch (error) {blocked=error;throw error}
          return api.createStudent(data)
        },
      },input,{
        knownId:job.student_id ? Number(job.student_id) : undefined,
        creationAttempted:job.creation_attempted===true,
        async beforeCreate() {
          await update(extend)
        },
      })
      // A matching account found after a lost POST response is sufficient to
      // reconcile the login, but does not prove the worker created the account.
      const uncertain=job.creation_attempted && !job.student_id && !created
      const tagState=ports.tagsEnabled && (created || uncertain)
        ? (created ? 'pending' : 'review') : null
      const link=`student_id=$3,linked_at=coalesce(linked_at,now()),${extend}`
      if (tagState) await update(link+',tag_state=$4,tag_updated_at=now()',student.id,tagState)
      else await update(link,student.id)
      return {student,tagState:tagState ?? job.tag_state}
    } catch (error) {
      if (blocked) throw blocked
      if (error instanceof RegularIdentityError)
        throw new Halt(error.code,error.code==='lookup' || (error.code==='create_unknown' && !job.creation_attempted))
      if (error instanceof Stale) throw error
      throw new Halt('binding')
    }
  })

  const studentId=profile.student.id
  if (ports.tagsEnabled && (profile.tagState==='pending'||profile.tagState==='running')) {
    // The LMS enrollment is independent of tagging. An interrupted submission
    // must be inspected rather than toggled a second time on a later attempt.
    const tag=regularStudentTag(row.section)
    let verified=false
    if (tag && profile.tagState==='pending' && access.ensureRegularTag) {
      await update(`tag_state='running',tag_updated_at=now(),${extend}`)
      let blocked:unknown
      try {
        const result=await access.ensureRegularTag({studentId,studentName:profile.student.name,
          studentPhone:input.studentPhone,tag,async beforeWrite(){
            try { await checkLogin(api,input,studentId); await recheck() }
            catch(error) {blocked=error;throw error}
          }})
        verified=result.verified===true && result.tag===tag && result.studentId===studentId
      } catch {
        // Do not swallow a changed identity, payment or expired lease.
        if (blocked) {
          await update("tag_state='review',tag_updated_at=now()")
          throw blocked
        }
      }
    }
    await update('tag_state=$3,tag_updated_at=now()',verified?'done':'review')
  }
  if (manual) {
    await recheck()
    return 'manual' as const
  }
  for (const {lectureId,firstLessonId,ids,state} of plans) {
    if (state==='done') continue
    const common={lectureId,studentId,studentName:profile.student.name,studentPhone:input.studentPhone,verifyFirstVideo:true as const}
    let stage=state
    const move=async(next:string,video?:boolean)=>{
      await advance(lectureId,stage,next,ids,studentId,video)
      stage=next
    }
    let blocked:unknown
    // The browser provider can call the guard at more than one confirmation
    // step. Preserve the underlying reason even if the provider sanitizes it.
    const beforeWrite=async()=>{
      try {
        await checkLogin(api,input,studentId)
        await recheck()
        await move(firstLessonId ? 'writing' : 'applying')
      } catch (error) {blocked=error;throw error}
    }
    let result:FirstLessonAccessResult
    try {
      if (firstLessonId) {
        // The lecture enrollment endpoint would also grant future months.
        result=await access.ensureFirstLessonAccess({...common,weeklyLectureId:firstLessonId,
          enrollmentRecorded:false,beforeWrite,recordEnrollment:async()=>{
            if (stage!=='writing') throw new Halt('unconfirmed')
            await move('enrolled')
          }})
      } else {
        if (stage==='pending') {
          common.studentName=await checkLogin(api,input,studentId)
          if (!sameIds(ids,selectLessons(await catalog(),lectureId,null))) throw new Halt('lesson')
          await recheck()
          await move('writing')
          const enrollment=await api.enroll(lectureId,studentId)
          if (enrollment.studentId!==studentId || enrollment.lectureId!==lectureId ||
              !sameIds(ids,[...enrollment.enrolledWeeklyLectureIds,...enrollment.alreadyEnrolledWeeklyLectureIds]))
            throw new Halt('enroll')
          await move('enrolled')
        }
        result=await access.ensureContentAccess({...common,weeklyLectureIds:[...ids],beforeWrite})
      }
    } catch (error) {
      const cause=blocked ?? error
      if (cause instanceof Stale) throw cause
      const noUncertainWrite=stage==='pending' || (!firstLessonId && stage==='enrolled')
      if (cause instanceof Halt) throw new Halt(cause.issue,noUncertainWrite && cause.retry)
      if (noUncertainWrite && error instanceof Error && error.message==='CONTENT_SESSION_BUSY')
        throw new Halt('busy',true)
      throw new Halt(!firstLessonId && stage==='writing' ? 'enroll' : 'access')
    }
    if (stage!==(firstLessonId?'enrolled':'applying') || result?.verified!==true ||
        result.lectureId!==lectureId || result.studentId!==studentId || !sameIds(ids,result.weeklyLectureIds))
      throw new Halt('access')
    await move('done',result.firstVideoVerified)
  }
  await recheck()
  const {rows:[count]}=await db.query(`SELECT count(*)::int AS n FROM regular27.lms_grants
    WHERE registration_id=$1 AND state='done'`,[args[0]])
  if (count.n!==plans.length) throw new Halt('unconfirmed')
  return 'done' as const
}

// The caller owns one dedicated database connection for this entire invocation.
export async function runNextLms(db:LedgerClient,ports:Ports,scope:Scope,requireGuard=false):Promise<Outcome> {
  const target=scopeSchema.parse(scope)
  const guard=requireGuard || (await db.query("SELECT to_regclass('regular27.lms_guard') IS NOT NULL AS present")).rows[0].present===true
  const work=await claim(db,target,ports.tagsEnabled===true,guard)
  if (!work) return 'empty'
  let issue:Issue|null=null
  let status:'done'|'manual'|'pending'|'review'
  try {
    status=await runJob(db,ports,work)
  } catch (error) {
    if (error instanceof UnlockFailure) throw error
    if (error instanceof Stale) return 'stale'
    issue=error instanceof Halt ? error.issue : 'unconfirmed'
    status=error instanceof Halt && error.retry && Number(work.job.attempts)<5 ? 'pending' : 'review'
  }
  try {
    const minutes=status==='review' ? 5*2**Math.min(3,Math.max(0,Number(work.job.attempts)-5)) : 1
    await work.update(`state=$3,issue=$4,lease=NULL,lease_until=NULL,
      next_try=now()+$5::integer*interval '1 minute',
      finished_at=CASE WHEN $3 IN ('done','manual') THEN now() END`,status,issue,minutes)
    return status
  } catch (error) {
    if (error instanceof Stale) return 'stale'
    throw error
  }
}

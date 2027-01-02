import {createHash, randomUUID} from 'node:crypto'
import type {LedgerClient} from '../daechion/ledger'
import type {PaymentProvider} from '../daechion/payssam'
import {billingBoard, confirmRegistration, decidePayment} from './payment'
export {readReceiptStatus} from './payment'
import {automationTransaction as transaction} from '../daechion/automation-store'
import {isExtraProductId, isRegularProductId, operonId} from './public'
import {enqueueLms, lmsIssues, regularStudentTag} from './lms-store'
import {
  confirmWeb, parseOnsite, parseOffer, parseWeb, quoteWeb, RegularPolicyError,
  type RegularStudent, type RegularSection, type RegularOffer,
} from './policy'

type Client = LedgerClient
export class GuardianMismatch extends Error {
  constructor(readonly review:string,readonly previous:string|null) {super('GUARDIAN_MISMATCH')}
}
export class IntakeError extends Error {
  constructor(readonly code: 'NOT_READY'|'REPLAY_CONFLICT'|'IDENTITY_REVIEW'|'ALREADY_REGISTERED'|
    'BILL_REVIEW'|'INVALID_KEY'|'CHECK_DATE'|'PAYMENT_REVIEW'|'CLASS_CHANGED'|'PAYER_BUSY') {
    super(code)
  }
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const dayKST = (time: number) => new Date(time + 9 * 3600000).toISOString().slice(0,10)
function label(s: RegularSection) {
  return (s.productName ? s.productName+' · ' : '') +
    (s.mode === 'online' ? '온라인' : s.campus + ' · ' + s.schedule)
}
// The class option is valid only for this exact offer, including changed schedules.
function choiceKey(offer:RegularOffer, section:RegularSection) {
  return digest([offer.productId,offer.year,offer.revision,section.mode==='online'?offer.onlineTuition:offer.offlineTuition,section])
}
async function config(c: Client, lock=false) {
  const {rows:[row]} = await c.query("SELECT *,to_regclass('regular27.products') IS NOT NULL AS multi FROM regular27.intake WHERE singleton" + (lock ? ' FOR UPDATE' : ''))
  if (!row?.roster_imported_at) throw new IntakeError('NOT_READY')
  return row
}

function activeOffer(raw:unknown) {
  const offer = parseOffer(raw)
  if (offer.year!==2027) throw new RegularPolicyError('OFFER_UNAVAILABLE')
  return offer
}
const summary = `SELECT r.id, r.student_key AS "studentKey", s.name AS "studentName", r.month,
  r.class_label AS "classLabel", r.source,
  (r.paid_amount IS NOT NULL OR coalesce(r.evidence->>'kind'='external',false)) AS paid,
  j.state AS "rosterState", (to_jsonb(l)->>'manual_access'='true') AS manual_access,
  to_jsonb(l)->>'tag_state' AS tag_state,r.section AS tag_section,
  (to_jsonb(l)->>'tag_state' IN ('pending','running') AND
    (to_jsonb(l)->>'tag_updated_at')::timestamptz<=now()-interval '10 minutes') AS tag_delayed,
  (j.state='pending' AND (j.next_try<=now()-interval '15 minutes' OR j.attempts>=5)) AS "rosterDelayed",
  CASE WHEN l.registration_id IS NOT NULL THEN (SELECT jsonb_build_object(
    'status',l.state,'issue',l.issue,'studentId',l.student_id::text,
    'completed',count(*) FILTER (WHERE g.state='done'),'total',count(*))
    || CASE WHEN count(*)>0 AND count(to_jsonb(g)->>'first_video_verified')=count(*)
      THEN jsonb_build_object('firstVideoVerified',bool_and((to_jsonb(g)->>'first_video_verified')::boolean))
      ELSE '{}'::jsonb END
    FROM regular27.lms_grants g WHERE g.registration_id=r.id) END AS lms
  FROM regular27.registrations r JOIN regular27.students s USING(student_key)
  JOIN regular27.roster_jobs j ON j.registration_id=r.id
  LEFT JOIN regular27.lms_jobs l ON l.registration_id=r.id WHERE r.state='confirmed'`

function displayRegistration({lms,manual_access,tag_state,tag_section,tag_delayed,...row}:Record<string,unknown>) {
  if (!lms) return row
  const info=lms as {issue:keyof typeof lmsIssues|null}
  return {...row,lms:{...info,...(manual_access===true && {manualAccess:true}),
    ...(tag_state && typeof tag_state==='string' ? {
      tagState:tag_delayed===true?'review':tag_state,tagName:regularStudentTag(tag_section),
    } : {}),issue:info.issue ? lmsIssues[info.issue] : null}}
}

function staffEnabled(offer:RegularOffer,allowHiddenStaff:boolean) {
  if(!isRegularProductId(offer.productId))return offer.webPublished!==false
  return offer.webPublished===true ||
    (allowHiddenStaff && offer.webPublished===false && !!offer.hiddenFromRevision &&
      offer.hiddenFromRevision!==offer.revision)
}

async function staffOffers(c:Client,cfg:Record<string,unknown>,allowHiddenStaff:boolean,lock=false) {
  const offers=cfg.offer ? [activeOffer(cfg.offer)] : []
  if(cfg.multi){
    const {rows}=await c.query(`SELECT product_id,offer FROM regular27.products
      WHERE offer->>'webPublished'='true' OR ($1::boolean AND offer ? 'hiddenFromRevision')
      ORDER BY created_at,product_id`+(lock?' FOR SHARE':''),[allowHiddenStaff])
    for(const row of rows){
      const offer=activeOffer(row.offer)
      if(offer.productId!==row.product_id||!isExtraProductId(offer.productId)||!offer.details)
        throw new IntakeError('CLASS_CHANGED')
      offers.push(offer)
    }
  }
  return offers.filter(o=>staffEnabled(o,allowHiddenStaff))
}

export async function adminClasses(c:Client,allowHiddenStaff=false) {
  const offers=await staffOffers(c,await config(c),allowHiddenStaff)
  const classes=offers.flatMap(offer=>offer.sections.flatMap(s=>s.mode==='offline' && s.enabled ? [{
    classId:choiceKey(offer,s), label:label(s), campus:s.campus, schedule:s.schedule,
    ...(s.productName && {productName:s.productName}),
  }] : []))
  const online=offers.flatMap(o=>!isRegularProductId(o.productId)?[]:o.sections.flatMap(s=>
    s.mode==='online' && s.enabled ? [{id:o.productId,choice:{classId:choiceKey(o,s),label:label(s)}}] : []))
  const original=online.find(o=>o.id===operonId)?.choice
  const extraOnline=online.flatMap(o=>o.id===operonId?[]:[o.choice])
  return {classes,...(original && {onlineClass:original}),...(extraOnline.length ? {extraOnline} : {})}
}

export async function adminBoard(c:Client,allowHiddenStaff=false) {
  const choices=await adminClasses(c,allowHiddenStaff)
  const registrations=(await c.query(summary+' ORDER BY r.confirmed_at DESC, r.id')).rows.map(displayRegistration)
  return {...choices,registrations,billing:await billingBoard(c)}
}

async function saveRequest(c:Client, key:string, fingerprint:string, id:string, source:string) {
  await c.query('INSERT INTO regular27.requests(request_key,fingerprint,registration_id,source) VALUES($1,$2,$3,$4)',
    [key,fingerprint,id,source])
}

async function replay(c:Client, key:string, hash:string) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(key))
    throw new IntakeError('INVALID_KEY')
  const {rows:[row]}=await c.query('SELECT * FROM regular27.requests WHERE request_key=$1',[key])
  if (row && row.fingerprint!==hash) throw new IntakeError('REPLAY_CONFLICT')
  return row ? String(row.registration_id) : undefined
}

// All first-registration writers take the singleton row lock before identity lookup.
// This serializes even cross-role phone collisions when neither record exists yet.
// No LMS, payment or Sheets calls run inside this transaction.
async function studentSlot(c:Client, student:RegularStudent, onsite?:{key:string;classId:string;review?:string}) {
  const {studentPhone,guardianPhone,name}=student
  const {rows}=await c.query(`SELECT s.*,r.id,r.class_id,r.mode,r.state,r.section,
      EXISTS (SELECT 1 FROM regular27.registrations closed
        WHERE closed.student_key=s.student_key AND closed.state='closed') AS previously_closed
    FROM regular27.students s LEFT JOIN regular27.registrations r ON r.student_key=s.student_key AND r.state<>'closed'
    WHERE student_phone IN ($1,$2) OR guardian_phone IN ($1,$2)
      OR (student_phone IS NULL AND replace(name,' ','')=replace($3,' ',''))`,
    [studentPhone,guardianPhone,name])
  const old=rows[0]
  if (old) {
    // Only an explicitly closed, never-paid application can be replaced.
    // Keep its immutable web quote and receipts. A matching student may
    // correct the old guardian / payer without absorbing another profile.
    if (rows.length===1 && !old.preexisting && old.previously_closed && !old.id &&
        old.student_phone===studentPhone && old.name===name) {
      if(onsite?.review)throw new IntakeError('IDENTITY_REVIEW')
      if (old.guardian_phone!==guardianPhone)
        await c.query('UPDATE regular27.students SET guardian_phone=$2 WHERE student_key=$1',[old.student_key,guardianPhone])
      return {key:String(old.student_key),waiting:null}
    }
    if (rows.length!==1 || old.student_phone!==studentPhone || old.name!==name ||
        (!onsite && guardianPhone && old.guardian_phone!==guardianPhone)) throw new IntakeError('IDENTITY_REVIEW')
    if (old.preexisting || old.state==='confirmed') throw new IntakeError('ALREADY_REGISTERED')
    if (old.state!=='waiting') throw new IntakeError('BILL_REVIEW')
    if(onsite && old.guardian_phone!==guardianPhone) {
      // Bind the second confirmation to the exact pending application and both
      // numbers. A blank field is an explicit removal, never implicit consent.
      const token=digest([onsite.key,onsite.classId,old.id,old.guardian_phone,student])
      if(onsite.review!==token)throw new GuardianMismatch(token,old.guardian_phone as string|null)
    } else if(onsite?.review)throw new IntakeError('IDENTITY_REVIEW')
    return {key:String(old.student_key), waiting:old}
  }
  if(onsite?.review)throw new IntakeError('IDENTITY_REVIEW')
  const {rows:[seq]}=await c.query('UPDATE regular27.intake SET next_number=next_number+1 WHERE singleton RETURNING next_number-1 AS n')
  const key='R27-'+String(seq.n).padStart(3,'0')
  await c.query('INSERT INTO regular27.students(student_key,name,student_phone,guardian_phone) VALUES($1,$2,$3,$4)',
    [key,name,studentPhone,guardianPhone])
  return {key,waiting:null}
}

async function rosterJob(c:Client,id:string) {
  await c.query('INSERT INTO regular27.roster_jobs(registration_id) VALUES($1)',[id])
}
export async function confirmOnsite(c:Client,key:string,raw:unknown,now=Date.now(),allowHiddenStaff=false) {
  const intake=parseOnsite(raw)
  const fingerprint=digest(['onsite',intake])
  return transaction(c,async()=>{
    const cfg=await config(c,true)
    const prior=await replay(c,key,fingerprint)
    if(prior) return {registration:displayRegistration((await c.query(summary+' AND r.id=$1',[prior])).rows[0]),duplicate:true}
    const offers=await staffOffers(c,cfg,allowHiddenStaff,true)
    const offer=offers.find(o=>o.sections.some(s=>s.enabled&&choiceKey(o,s)===intake.classId))
    if(!offer||((intake.manualAccess || intake.evidence.kind==='external') && !isRegularProductId(offer.productId)))
      throw new IntakeError('CLASS_CHANGED')
    const section=offer.sections.find(s=>s.enabled && (s.mode==='offline'||isRegularProductId(offer.productId)) && choiceKey(offer,s)===intake.classId)
    if(!staffEnabled(offer,allowHiddenStaff) || !section)throw new IntakeError('CLASS_CHANGED')
    const tuition=section.mode==='offline'?offer.offlineTuition:offer.onlineTuition
    const receipt=intake.evidence.kind==='receipt' ? intake.evidence : null
    const confirmedAt = new Date(now).toISOString()
    const confirmedDay = dayKST(now)
    const rosterMonth = confirmedDay.slice(0,7)
    if(receipt && receipt.paidOn>confirmedDay)throw new IntakeError('CHECK_DATE')
    const slot=await studentSlot(c,intake.student,{key,classId:intake.classId,review:intake.guardianReview})
    const id=slot.waiting ? String(slot.waiting.id) : randomUUID()
    const evidence=[JSON.stringify(intake.evidence),intake.checkedBy,receipt?.amount??null,receipt?.paidOn??null]
    if(slot.waiting) {
      // Keep the original web quote and request for audit. Only a genuinely unclaimed
      // web request can convert to on-site. A reserved bill never expires into a retry.
      if(slot.waiting.class_id!==section.classId ||
         slot.waiting.mode!==section.mode) throw new IntakeError('IDENTITY_REVIEW')
      const result=await c.query(`UPDATE regular27.registrations SET source='onsite',state='confirmed',
        textbook_fee=0,confirmed_at=$9,month=$10,evidence=$2,checked_by=$3,paid_amount=$4,paid_on=$5
        WHERE id=$1 AND source='web' AND state='waiting' AND section=$6::jsonb AND tuition=$7 AND web_quote->>'productId'=$8
          AND NOT EXISTS(SELECT 1 FROM regular27.bills WHERE registration_id=$1) RETURNING id`,
        [id,...evidence,JSON.stringify(section),tuition,offer.productId,confirmedAt,rosterMonth])
      if(!result.rows.length)throw new IntakeError('BILL_REVIEW')
      // The immutable web quote retains the original guardian for audit.
      if(intake.guardianReview)await c.query('UPDATE regular27.students SET guardian_phone=$2 WHERE student_key=$1',
        [slot.key,intake.student.guardianPhone])
    } else {
      await c.query(`INSERT INTO regular27.registrations(id,student_key,class_id,class_label,month,mode,
        source,state,tuition,textbook_fee,section,confirmed_at,evidence,checked_by,paid_amount,paid_on)
        VALUES($1,$2,$3,$4,$5,$13,'onsite','confirmed',$6,0,$7,$12,$8,$9,$10,$11)`,
        [id,slot.key,section.classId,label(section),rosterMonth,tuition,JSON.stringify(section),...evidence,confirmedAt,section.mode])
    }
    if(intake.noticePhone)await c.query('UPDATE regular27.registrations SET notice_phone=$2 WHERE id=$1',[id,intake.noticePhone])
    await saveRequest(c,key,fingerprint,id,'onsite')
    await rosterJob(c,id)
    if(isRegularProductId(offer.productId)) await enqueueLms(c,id,section,intake.manualAccess===true)
    return {registration:displayRegistration((await c.query(summary+' AND r.id=$1',[id])).rows[0]),duplicate:false}
  })
}

export async function previewWeb(c:Client,raw:unknown) {
  return quoteWeb(activeOffer((await config(c)).offer),raw)
}

export async function registerWeb(c:Client,key:string,raw:unknown,expectedSnapshot:string,
  web?: {productId:string; version:string; agreed:true}) {
  // The web route must pass the validated, confirmed contact input, not a client quote.
  const extra=isExtraProductId(web?.productId) ? web.productId : undefined
  const fingerprint=digest(['web',expectedSnapshot,parseWeb(raw),...(extra ? [extra] : [])])
  return transaction(c,async()=>{
    const cfg=await config(c,true)
    const prior=await replay(c,key,fingerprint)
    if(prior) return {id:prior,duplicate:true}
    // Serialize the quote with edits to this product as well as the global
    // identity check. Receipts and replays do not depend on a current listing.
    const offer=activeOffer(extra ? (await c.query(
      'SELECT offer FROM regular27.products WHERE product_id=$1 FOR SHARE',[extra])).rows[0]?.offer : cfg.offer)
    if ((isRegularProductId(offer.productId) && !web?.agreed) || offer.webPublished===false || (web && (offer.webPublished!==true ||
      offer.productId!==web.productId || offer.revision!==web.version))) throw new RegularPolicyError('OFFER_CHANGED')
    const q=confirmWeb(offer,raw,expectedSnapshot)
    const slot=await studentSlot(c,q.student)
    if(slot.waiting) throw new IntakeError('ALREADY_REGISTERED')
    // Limit bursts from different, unverified applicants to the same payer. Reject
    // before commit so the student can retry later and replay stays idempotent.
    if (isRegularProductId(q.productId) && (await c.query(`SELECT 1 FROM regular27.registrations
      WHERE source='web' AND web_quote->>'payerPhone'=$1 AND created_at>now()-interval '10 minutes'
      LIMIT 1 OFFSET 2`,[q.payerPhone])).rows.length) throw new IntakeError('PAYER_BUSY')
    const id=randomUUID()
    await c.query(`INSERT INTO regular27.registrations(id,student_key,class_id,class_label,mode,source,
       state,tuition,textbook_fee,section,web_quote) VALUES($1,$2,$3,$4,$5,'web','waiting',$6,$7,$8,$9)`,
       [id,slot.key,q.classId,label(q.section),q.mode,q.tuition,q.textbookFee,JSON.stringify(q.section),
        JSON.stringify(web ? {...q, consentAt:new Date().toISOString()} : q)])
    await saveRequest(c,key,fingerprint,id,'web')
    return {id,duplicate:false}
  })
}

// Worker-only boundary. A successful reservation is the only authorization to try
// the provider once. Lost acknowledgements require inquiry by this same bill ID.
export async function reserveFirstBill(c:Client,id:string,account:string,billId:string) {
  return transaction(c,async()=>{
    await config(c,true)
    if((await c.query("SELECT to_regclass('regular27.billing_guard') IS NOT NULL AS present")).rows[0].present &&
        !(await c.query('SELECT registration_id FROM regular27.billing_guard WHERE registration_id=$1 AND reason IS NULL',[id])).rows.length)
      throw new IntakeError('BILL_REVIEW')
    const {rows:[r]}=await c.query(`UPDATE regular27.registrations SET state='reserved'
      WHERE id=$1 AND source='web' AND state='waiting' RETURNING web_quote`,[id])
    if(!r)throw new IntakeError('BILL_REVIEW')
    await c.query('INSERT INTO regular27.bills(registration_id,account,bill_id) VALUES($1,$2,$3)',[id,account,billId])
    return r.web_quote
  })
}

export async function verifyFirstPayment(c:Client,id:string,provider:PaymentProvider,now=Date.now()) {
  const {rows:[bill]}=await c.query(`SELECT b.*,r.state,r.tuition+r.textbook_fee AS total
    FROM regular27.bills b JOIN regular27.registrations r ON r.id=b.registration_id WHERE r.id=$1 AND r.source='web'`,[id])
  if(!bill || bill.account!==provider.accountId)throw new IntakeError('PAYMENT_REVIEW')
  if(bill.state==='confirmed' && bill.paid_at)return 'confirmed'
  // Managed bills must go through the polling lease, including review and cancellation checks.
  if(bill.phase!=='unmanaged'||bill.state!=='reserved')throw new IntakeError('PAYMENT_REVIEW')
  const decision=decidePayment(await provider.read(String(bill.bill_id)),
    {bill_id:bill.bill_id,total:bill.total,reserved_at:bill.reserved_at},now)
  if(decision.state==='waiting')return 'waiting'
  if(decision.state!=='paid')throw new IntakeError('PAYMENT_REVIEW')
  return transaction(c,async()=>{
    const recorded=await c.query(`UPDATE regular27.bills SET paid_at=$4 WHERE registration_id=$1 AND account=$2
      AND bill_id=$3 AND phase='unmanaged' AND paid_at IS NULL RETURNING registration_id`,
      [id,bill.account,bill.bill_id,decision.approvedAt])
    if(!recorded.rows.length)throw new IntakeError('PAYMENT_REVIEW')
    await confirmRegistration(c,id,decision,now)
    return 'confirmed'
  })
}

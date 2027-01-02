import {z} from 'zod'
import {automationTransaction as transaction} from '../daechion/automation-store'
import type {LedgerClient} from '../daechion/ledger'
import {readRegularBody,sameSite,type AdminPorts} from './admin-http'
import {regularProductPattern} from './public'

const field=(max:number)=>z.string().trim().min(1).max(max).regex(/^[^\p{C}\p{Zl}\p{Zp}]+$/u)
const actions=z.enum(['pause','resume','cancel','reread','unissued','verify_destroyed'])
const schema=z.strictObject({
  registrationId:z.uuidv4(),requestKey:z.uuidv4(),binding:z.string().regex(/^[0-9a-f]{64}$/),
  lastAction:z.uuidv4().nullable(),checkedAt:z.iso.datetime().nullable(),
  billId:z.string().regex(/^8\d{19}$/).nullable(),action:actions,checkedBy:field(60),reason:field(240),
  confirmed:z.literal(true),confirmedMissing:z.string().regex(/^8\d{19}$/).optional(),
}).refine(x=>x.action==='unissued' ? x.billId!==null && x.confirmedMissing===x.billId : !x.confirmedMissing)
export type BillAction=z.infer<typeof actions>
type Input=z.infer<typeof schema>
type Entry={
  registrationId:string;studentKey:string;name:string;classLabel:string;total:number;suffix:string
  billId:string|null;binding:string;lastAction:string|null;checkedAt:string|null;createdAt:string
  status:'waiting'|'paused'|'stale'|'unresolved'|'time'|'conflict'
  canCloseMissing:boolean;actions:BillAction[]
}
export type BillingRecoveryBoard=Entry[]
class Changed extends Error {}

// A re-read cannot create an invoice. Releasing an unissued attempt requires
// a separate human decision, an intervening lookup, and no positive observation
// in the lifetime of this attempt. A timeout alone can never close anything.
async function board(db:LedgerClient,id?:string):Promise<BillingRecoveryBoard> {
  const {rows}=await db.query<Omit<Entry,'actions'>>(`SELECT
      r.id AS "registrationId",r.student_key AS "studentKey",s.name,r.class_label AS "classLabel",
      r.tuition+r.textbook_fee AS total,right(r.web_quote->>'payerPhone',4) AS suffix,
      b.bill_id AS "billId",i.binding,a.request_key AS "lastAction",
      b.checked_at AS "checkedAt",r.created_at AS "createdAt",
      CASE WHEN r.state='waiting' THEN coalesce(g.reason,'waiting')
        WHEN b.reason='time' THEN 'time' WHEN b.reason='destroyed' THEN 'conflict'
        ELSE 'unresolved' END AS status,
      coalesce(b.phase='uncertain' AND b.reason='read_failed' AND b.read_failures>=3
        AND NOT b.observed AND b.sent_at IS NULL AND b.reserved_at<=now()-interval '15 minutes'
        AND a.action='reread' AND a.bill_id=b.bill_id AND a.binding=i.binding
        AND b.checked_at>a.acted_at AND a.acted_at>=now()-interval '10 minutes'
        AND b.checked_at>=now()-interval '10 minutes' AND b.next_check>now(),false) AS "canCloseMissing"
    FROM regular27.registrations r JOIN regular27.students s USING(student_key)
    JOIN regular27.lms_inputs i ON i.registration_id=r.id
    LEFT JOIN regular27.billing_guard g ON g.registration_id=r.id
    LEFT JOIN regular27.bills b ON b.registration_id=r.id
    LEFT JOIN LATERAL (
      SELECT request_key,action,acted_at,binding,bill_id FROM regular27.bill_actions
        WHERE registration_id=r.id ORDER BY acted_at DESC,request_key LIMIT 1
    ) a ON true
    WHERE r.source='web' AND r.web_quote->>'productId' ~ $1 AND ($2::uuid IS NULL OR r.id=$2)
      AND NOT s.preexisting AND r.paid_amount IS NULL AND r.paid_on IS NULL AND r.confirmed_at IS NULL
      AND EXISTS (SELECT FROM regular27.requests WHERE registration_id=r.id AND source='web')
      AND NOT EXISTS (SELECT FROM regular27.lms_jobs WHERE registration_id=r.id)
      AND NOT EXISTS (SELECT FROM regular27.roster_jobs WHERE registration_id=r.id)
      AND ((r.state='waiting' AND g.registration_id IS NOT NULL AND b.bill_id IS NULL)
        OR (r.state='reserved' AND b.paid_at IS NULL AND b.check_token IS NULL AND (
          (b.phase='uncertain' AND b.reason='read_failed' AND b.read_failures>=3)
          OR (b.phase='review' AND b.reason='time' AND b.read_failures>=4)
          OR (b.phase='review' AND b.reason='destroyed' AND EXISTS (
            SELECT FROM regular27.bill_closures c WHERE c.registration_id=r.id
              AND c.bill_id=b.bill_id AND c.state='blocked_unpaid')))))
    ORDER BY (r.state='waiting' AND g.reason IS NULL),r.created_at,r.id`,[regularProductPattern,id??null])
  return rows.map(row=>({...row,
    checkedAt:row.checkedAt ? new Date(row.checkedAt).toISOString() : null,
    createdAt:new Date(row.createdAt).toISOString(),
    actions:row.status==='waiting' ? ['pause','cancel'] : row.status==='paused' || row.status==='stale'
      ? ['resume','cancel'] : row.status==='conflict' ? ['verify_destroyed']
      : row.canCloseMissing ? ['unissued','reread'] : ['reread'],
  }))
}

async function act(db:LedgerClient,data:Input) {
  const {registrationId:id,requestKey,action,billId,binding,checkedBy,reason}=data
  return transaction(db,async()=>{
    const ready=await db.query('SELECT singleton FROM regular27.intake WHERE singleton AND roster_imported_at IS NOT NULL FOR UPDATE')
    if (!ready.rows.length) throw new Changed()
    const {rows:[prior]}=await db.query(`SELECT registration_id,binding,action,bill_id,checked_by,reason
      FROM regular27.bill_actions WHERE request_key=$1`,[requestKey])
    if (prior) {
      if (prior.registration_id!==id || prior.binding!==binding || prior.action!==action ||
          prior.bill_id!==billId || prior.checked_by!==checkedBy || prior.reason!==reason) throw new Changed()
      return {ok:true,duplicate:true}
    }
    // Serialize with admission/dispatch and with any in-flight payment lease.
    await db.query('SELECT registration_id FROM regular27.bills WHERE registration_id=$1 FOR UPDATE',[id])
    await db.query(`SELECT r.id FROM regular27.registrations r JOIN regular27.students s USING(student_key)
      WHERE r.id=$1 FOR UPDATE OF r,s`,[id])
    const [item]=await board(db,id)
    if (!item || item.binding!==binding || item.lastAction!==data.lastAction || item.billId!==billId ||
        item.checkedAt!==data.checkedAt || !item.actions.includes(action)) throw new Changed()
    await db.query(`INSERT INTO regular27.bill_actions
      (request_key,registration_id,action,binding,bill_id,checked_by,reason) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [requestKey,id,action,binding,billId,checkedBy,reason])
    if (action==='resume') {
      // An outstanding preflight lease becomes stale and cannot authorize send.
      await db.query('UPDATE regular27.lms_bill_checks SET next_try=now() WHERE registration_id=$1',[id])
    } else if (action==='cancel' || action==='unissued') {
      const result=await db.query(`UPDATE regular27.registrations SET state='closed'
        WHERE id=$1 AND source='web' AND state=$2 RETURNING id`,[id,action==='cancel'?'waiting':'reserved'])
      if(!result.rows.length) throw new Changed()
    } else if (action==='reread') {
      await db.query(`UPDATE regular27.bills SET
        next_check=CASE WHEN phase='uncertain' THEN now() END,
        read_failures=CASE WHEN phase='review' THEN 0 ELSE read_failures END
        WHERE registration_id=$1 AND bill_id=$2`,[id,billId])
    } else if (action==='verify_destroyed') {
      const previous=await db.query(`UPDATE regular27.bill_closures SET state='retry'
        WHERE registration_id=$1 AND bill_id=$2 AND state='blocked_unpaid' RETURNING request_key`,[id,billId])
      if(previous.rows.length!==1) throw new Changed()
      const result=await db.query(`INSERT INTO regular27.bill_closures
        (request_key,registration_id,bill_id,checked_by,reason) VALUES ($1,$2,$3,$4,$5)
        ON CONFLICT DO NOTHING RETURNING request_key`,[requestKey,id,billId,checkedBy,reason])
      if(!result.rows.length) throw new Changed()
    }
    return {ok:true,duplicate:false}
  })
}

const reply=(body:unknown,status=200)=>Response.json(body,{status,headers:{
  'Cache-Control':'private, no-store','X-Robots-Tag':'noindex, nofollow',
}})
export async function regularBillingRecovery(request:Request,ports:AdminPorts) {
  try {
    if (!ports.enabled)return reply({},404)
    if (!await ports.authed())return reply({},401)
    if (request.method==='GET')return reply(await ports.run(db=>board(db)))
    if (request.method!=='POST')return reply({},405)
    if (!sameSite(request,ports.origin))return reply({},403)
    const body=await readRegularBody(request,3072)
    if ('failure' in body)return body.failure
    const parsed=schema.safeParse(body.data)
    if (!parsed.success)return reply({error:'신청 정보, 청구번호, 확인자와 사유를 확인해 주세요.'},400)
    return reply(await ports.run(db=>act(db,parsed.data)))
  } catch (error) {
    if (error instanceof Changed)return reply({error:'다른 확인이나 처리가 진행됐습니다. 새로 조회해 주세요.'},409)
    return reply({error:'청구 내역을 확인할 수 없습니다. 새로고침 후 처리 결과를 확인해 주세요.'},503)
  }
}

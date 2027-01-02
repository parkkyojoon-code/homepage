import {randomUUID} from 'node:crypto'
import {z} from 'zod'
import type {LedgerClient} from '../daechion/ledger'
import {automationTransaction as transaction} from '../daechion/automation-store'
import {sameSite,readRegularBody,type AdminPorts} from './admin-http'
import {lmsIssues} from './lms-store'

const reasons={
  ...lmsIssues,
  quote:'신청 정보가 접수 당시와 다릅니다. 학생 정보와 원래 신청 내용을 대조해 주세요.',
  legacy:'프로세스2에서 같은 로그인 번호를 처리 중입니다.',
  paused:'관리자가 계정 생성·수강 등록을 중지했습니다.',
  stale:'수납 확인 후 24시간이 지났거나 재확인 후 등록 정보가 바뀌었습니다.',
  delayed:'대치온 청구 전 점검이 지연되고 있습니다.',
}
const input=z.strictObject({
  id:z.uuidv4(),binding:z.string().regex(/^[0-9a-f]{64}$/),lastAction:z.uuidv4().nullable(),
  action:z.enum(['pause','resume','retry']),checkedBy:z.string().trim().min(1).max(40).regex(/^[^\p{C}\p{Zl}\p{Zp}]+$/u),
  confirmed:z.literal(true),
})
type Hold={kind:'missing'|'order'|'application';ref:string|null;heldSince:string|null;
  contact:'student'|'guardian'|null;overdue:boolean}
type Item={id:string;studentKey:string;classLabel:string;source:'web'|'onsite';binding:string|null;
  reason:keyof typeof reasons|null;canManage:boolean;lastAction:string|null;holds:Hold[];retry:boolean}
export type LmsBoard=Array<Item&{message:string;action:'pause'|'resume'|'retry'|null}>

async function list(db:LedgerClient):Promise<LmsBoard> {
  const {rows}=await db.query<Item>(`SELECT r.id,r.student_key AS "studentKey",r.class_label AS "classLabel",r.source,
    coalesce(v.binding,g.binding) AS binding,coalesce(v.last_action,g.last_action) AS "lastAction",
    (v.registration_id IS NOT NULL OR g.can_manage IS TRUE) AS "canManage",
    v.registration_id IS NOT NULL AS retry,
    CASE WHEN g.reason IS NOT NULL THEN g.reason WHEN h.holds IS NOT NULL THEN 'legacy'
      WHEN r.state='waiting' THEN coalesce(c.issue,'delayed')
      WHEN j.state='review' THEN j.issue END AS reason,
    coalesce(h.holds,'[]'::jsonb) AS holds
    FROM regular27.registrations r
    LEFT JOIN regular27.lms_jobs j ON j.registration_id=r.id
    LEFT JOIN regular27.lms_guard g ON g.registration_id=r.id
    LEFT JOIN regular27.lms_resumable v ON v.registration_id=r.id
    LEFT JOIN regular27.lms_bill_checks c ON c.registration_id=r.id
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object('kind',kind,'ref',ref,'contact',contact,'heldSince',held_since,
        'overdue',held_since IS NULL OR held_since<=now()-interval '15 minutes')) AS holds
      FROM regular27.lms_legacy_holds h WHERE h.registration_id=r.id
    ) h ON true
    WHERE g.registration_id IS NOT NULL OR h.holds IS NOT NULL OR v.registration_id IS NOT NULL
      OR (r.source='web' AND r.state='waiting' AND
        (c.issue IS NOT NULL OR r.created_at<=now()-interval '15 minutes'))
    ORDER BY r.created_at DESC,r.id`)
  return rows.map(item=>({...item,
    message:item.reason ? reasons[item.reason] : '직접 등록 후 대치온 처리 대기 중입니다.',
    action:!item.canManage ? null : item.retry ? 'retry' :
      item.reason==='paused' || item.reason==='stale' ? 'resume' : 'pause',
  }))
}
class Changed extends Error {}
async function act(db:LedgerClient,data:z.infer<typeof input>) {
  await transaction(db,async()=>{
    // Freeze identity and the worker lease before reading the operator's exact
    // confirmation. A replacement lease or external write wins the race.
    await db.query(`SELECT r.id FROM regular27.registrations r JOIN regular27.students s USING(student_key)
      WHERE r.id=$1 AND r.state='confirmed' FOR UPDATE OF r,s`,[data.id])
    await db.query('SELECT registration_id FROM regular27.lms_jobs WHERE registration_id=$1 FOR UPDATE',[data.id])
    if(data.action==='retry'){
      await db.query('SELECT lecture_id FROM regular27.lms_grants WHERE registration_id=$1 FOR UPDATE',[data.id])
      await db.query('SELECT bill_id FROM regular27.bills WHERE registration_id=$1 FOR UPDATE',[data.id])
      const {rows:[v]}=await db.query(`SELECT binding,input_binding,last_action FROM regular27.lms_resumable
        WHERE registration_id=$1`,[data.id])
      if(!v || v.binding!==data.binding || v.last_action!==data.lastAction)throw new Changed()
      await db.query(`INSERT INTO regular27.lms_actions(id,registration_id,binding,action,checked_by)
        VALUES($1,$2,$3,'resume',$4)`,[randomUUID(),data.id,v.input_binding,data.checkedBy])
      await db.query(`UPDATE regular27.lms_jobs SET state='pending',lease=NULL,lease_until=NULL,
        next_try=now(),issue=NULL WHERE registration_id=$1`,[data.id])
      return
    }
    const {rows:[g]}=await db.query(`SELECT binding,last_action,reason FROM regular27.lms_guard
      WHERE registration_id=$1 AND can_manage`,[data.id])
    if (!g || g.binding!==data.binding || g.last_action!==data.lastAction ||
      (data.action==='resume')!==(g.reason!==null)) throw new Changed()
    await db.query(`INSERT INTO regular27.lms_actions(id,registration_id,binding,action,checked_by)
      VALUES($1,$2,$3,$4,$5)`,[randomUUID(),data.id,data.binding,data.action,data.checkedBy])
    // Invalidate an in-flight read. reserveCreation and subsequent writes
    // compare that same lease. Nothing here creates or revokes LMS rights.
    await db.query(`UPDATE regular27.lms_jobs SET state='pending',lease=NULL,lease_until=NULL,
      next_try=now(),issue=NULL WHERE registration_id=$1`,[data.id])
  })
}
const reply=(body:unknown,status=200)=>Response.json(body,{status,headers:{
  'Cache-Control':'private, no-store','X-Robots-Tag':'noindex, nofollow',
}})
export async function regularLmsSafeguards(req:Request,ports:AdminPorts) {
  try {
    if (!ports.enabled) return reply({},404)
    if (!await ports.authed()) return reply({},401)
    if (req.method==='GET') return reply(await ports.run(list))
    if (req.method!=='POST') return reply({},405)
    if (!sameSite(req,ports.origin)) return reply({},403)
    const body=await readRegularBody(req)
    if ('failure' in body) return body.failure
    const parsed=input.safeParse(body.data)
    if (!parsed.success) return reply({error:'확인자와 신청 내용을 확인해 주세요.'},400)
    await ports.run(db=>act(db,parsed.data))
    return reply({ok:true})
  } catch(e) {
    if (e instanceof Changed) return reply({error:'대치온 작업 상태나 등록 정보가 변경됐습니다. 다시 조회해 주세요.'},409)
    return reply({error:'대치온 처리 상태를 확인할 수 없습니다. 새로고침 후 확인해 주세요.'},503)
  }
}

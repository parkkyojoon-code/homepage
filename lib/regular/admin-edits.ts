import {createHash,randomBytes} from 'node:crypto'
import {isDeepStrictEqual} from 'node:util'
import {z} from 'zod'
import {automationTransaction as transaction} from '../daechion/automation-store'
import type {LedgerClient} from '../daechion/ledger'
import {editSchema,type OnsiteEvidence,type RegularStudent} from './policy'
import {noticePhoneSql} from './notice-recipient'

export class EditError extends Error {
  constructor(message:string,readonly status=409){super(message)}
}

const uuid=z.uuidv4()
type Contact={student:RegularStudent;noticePhone:string;evidence:OnsiteEvidence|null}
type Detail=Contact&{id:string;version:number;source:'web'|'onsite';checkedBy:string|null}
const select=`SELECT r.id,r.edit_version AS version,r.source,r.checked_by AS "checkedBy",
  r.evidence,${noticePhoneSql} AS "noticePhone",
  jsonb_build_object('name',s.name,'studentPhone',s.student_phone,'guardianPhone',s.guardian_phone) AS student`
const from=` FROM regular27.registrations r JOIN regular27.students s USING(student_key)
  JOIN regular27.roster_jobs j ON j.registration_id=r.id
  WHERE r.id=$1 AND r.state='confirmed' AND NOT s.preexisting`

// Only one explicitly opened record exposes full contact information.
export async function editDetails(db:LedgerClient,id:string) {
  if(!uuid.safeParse(id).success)throw new EditError('등록 번호를 다시 확인해 주세요.',400)
  const {rows:[record]}=await db.query(select+from,[id])
  if(!record)throw new EditError('수정 가능한 등록 내역이 없습니다.',404)
  return record
}

async function contactGuards(db:LedgerClient,id:string,identity:boolean) {
  // Serialize against link binding and message reservation. A sender already
  // outside its transaction must finish before the intended recipient changes.
  const {rows:[link]}=await db.query('SELECT state,lease FROM regular27.discord_links WHERE registration_id=$1 FOR UPDATE',[id])
  if(link?.lease)throw new EditError('디스코드 연결을 처리 중입니다. 완료 후 다시 확인해 주세요.')
  if(link){
    // Never resend after a lost acknowledgement. Retire only interrupted
    // reservations, using the same two-minute boundary as the status board.
    await db.query(`UPDATE regular27.welcome_messages SET state='review',reason='interrupted',finished_at=now()
      WHERE registration_id=$1 AND state='sending' AND reserved_at<=now()-interval '2 minutes'`,[id])
    await db.query(`UPDATE regular27.discord_reissues SET state='review',finished_at=now(),token_hash=NULL
      WHERE registration_id=$1 AND state='sending' AND reserved_at<=now()-interval '2 minutes'`,[id])
    for(const table of ['welcome_messages','discord_reissues']){
      const sending=await db.query(`SELECT 1 FROM regular27.${table} WHERE registration_id=$1 AND state='sending' FOR UPDATE`,[id])
      if(sending.rows.length)throw new EditError('알림톡 발송 처리 중입니다. 발송 결과를 확인한 후 수정해 주세요.')
    }
    await db.query(`UPDATE regular27.discord_reissues SET token_hash=NULL,
      finished_at=CASE WHEN state='queued' THEN now() ELSE finished_at END,
      state=CASE WHEN state='queued' THEN 'cancelled' ELSE state END
      WHERE registration_id=$1 AND (state='queued' OR token_hash IS NOT NULL)`,[id])
    if(link.state==='issued'){
      // Keep self-service reissue available without retaining a usable token.
      await db.query(`UPDATE regular27.discord_links SET generation=generation+1,token_hash=$2,expires_at=now()
        WHERE registration_id=$1 AND state='issued'`,[id,randomBytes(32).toString('base64url')])
      await db.query('DELETE FROM regular27.discord_sessions WHERE registration_id=$1',[id])
    }
  }
  if(identity)await db.query('DELETE FROM regular27.card_checks WHERE registration_id=$1',[id])
}

export async function editRegistration(db:LedgerClient,key:string,raw:unknown,now=Date.now()){
  const parsed=editSchema.safeParse(raw)
  if(!uuid.safeParse(key).success || !parsed.success)
    throw new EditError('학생 정보, 안내 수신자, 수납 근거와 수정 사유를 확인해 주세요.',400)
  const input=parsed.data
  const {id,student,noticePhone,evidence,checkedBy,reason}=input
  const fingerprint=createHash('sha256').update(JSON.stringify(input)).digest('hex')
  const result=await transaction(db,async()=>{
    // Same registration / identity lock order as the intake and card workers.
    const ready=await db.query('SELECT 1 FROM regular27.intake WHERE singleton AND roster_imported_at IS NOT NULL FOR UPDATE')
    if(!ready.rows.length)throw new EditError('명단 연결을 확인해 주세요.',503)
    const {rows:[prior]}=await db.query('SELECT fingerprint FROM regular27.admin_edits WHERE request_key=$1',[key])
    if(prior){
      if(prior.fingerprint!==fingerprint)throw new EditError('같은 요청으로 다른 내용을 저장할 수 없습니다.')
      return {ok:true,duplicate:true}
    }
    const {rows:[row]}=await db.query<Detail & Record<string,unknown>>(select+`,
      r.student_key,r.month,r.class_label,r.tuition,r.mode,r.paid_amount,r.paid_on::text AS paid_date,
      r.notice_phone AS sheet_phone,j.state AS sync,j.attempts,j.lease,j.previous_entry,
      (to_jsonb(j)->>'write_started')::boolean AS write_started`+from+' FOR UPDATE OF r,s,j',[id])
    if(!row || row.version!==input.version)throw new EditError('등록 내용이 변경됐습니다. 최신 정보를 다시 불러와 주세요.')
    if((row.source==='onsite')!==!!evidence)throw new EditError('직접 등록 건의 수납 내역만 수정할 수 있습니다.',400)
    if(evidence?.kind==='receipt' && evidence.paidOn>new Date(now+9*3600000).toISOString().slice(0,10))
      throw new EditError('미래 날짜로 수납을 확인할 수 없습니다.',400)
    const changed=!isDeepStrictEqual(row.student,student)
    const recipient=row.noticePhone!==noticePhone
    if(!changed && !recipient && isDeepStrictEqual(row.evidence,evidence??null))throw new EditError('수정할 내용이 없습니다.',400)
    async function holdOnConflict(message:string) {
      if((changed||recipient) && row.write_started!=null) {
        const hold=await db.query(`INSERT INTO regular27.discord_pauses(registration_id)
          SELECT registration_id FROM regular27.confirmed_enrollments e WHERE e.registration_id=$1
            AND NOT EXISTS (SELECT 1 FROM regular27.discord_links WHERE registration_id=$1)
          ON CONFLICT DO NOTHING RETURNING registration_id`,[id])
        if(hold.rows.length)return {held:true as const,message}
      }
      throw new EditError(message)
    }
    if(row.lease || (row.sync!=='synced' && (row.write_started ?? (row.sync==='review'|| Number(row.attempts)>0))))
      return holdOnConflict('이전 시트 반영 결과를 먼저 확인해 주세요. 반영 완료 후 수정할 수 있습니다.')
    if(changed && (await db.query(`SELECT 1 FROM regular27.students
      WHERE student_key<>$1 AND (student_phone IN ($2,$3) OR guardian_phone IN ($2,$3)
        OR (student_phone IS NULL AND replace(name,' ','')=replace($4,' ','')))`,
    [row.student_key,student.studentPhone,student.guardianPhone,student.name])).rows.length)
      return holdOnConflict('기존 명단의 다른 학생 또는 보호자 정보와 겹칩니다. 연락처를 다시 확인해 주세요.')
    const {rows:[lms]}=await db.query(`SELECT state,student_id,creation_attempted FROM regular27.lms_jobs
      WHERE registration_id=$1 FOR UPDATE`,[id])
    if(lms?.state==='running')return holdOnConflict('대치온 등록을 처리 중입니다. 완료 후 다시 확인해 주세요.')
    if(changed && lms?.state==='pending' && (lms.student_id || lms.creation_attempted))
      await db.query("UPDATE regular27.lms_jobs SET state='review',issue='binding' WHERE registration_id=$1",[id])
    if(changed||recipient)await contactGuards(db,id,changed)
    const previous={student:row.student,noticePhone:row.noticePhone,evidence:row.evidence,checkedBy:row.checkedBy}
    const next={student,noticePhone,evidence:evidence??null,checkedBy}
    await db.query(`INSERT INTO regular27.admin_edits(request_key,registration_id,version,fingerprint,checked_by,reason,previous_data,new_data)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[key,id,row.version+1,fingerprint,checkedBy,reason,JSON.stringify(previous),JSON.stringify(next)])
    if(changed)await db.query(`UPDATE regular27.students SET name=$2,student_phone=$3,guardian_phone=$4 WHERE student_key=$1`,
      [row.student_key,student.name,student.studentPhone,student.guardianPhone])
    await db.query('UPDATE regular27.registrations SET notice_phone=$2,edit_version=edit_version+1 WHERE id=$1',[id,noticePhone])
    if(evidence)await db.query(`UPDATE regular27.registrations SET evidence=$2,checked_by=$3,paid_on=$4,paid_amount=$5
      WHERE id=$1 AND source='onsite'`,[id,JSON.stringify(evidence),checkedBy,evidence.kind==='receipt'?evidence.paidOn:null,
      evidence.kind==='receipt'?evidence.amount:null])
    // Multiple edits may precede the first worker pass. Keep the earliest known
    // sheet image until both tabs reflect the final values.
    const before=row.sync==='synced'?{
      id,studentKey:row.student_key,studentName:row.student.name,studentPhone:row.student.studentPhone,
      guardianPhone:row.student.guardianPhone,month:row.month,classLabel:row.class_label,mode:row.mode,
      source:row.source,paid:row.paid_amount!==null||row.evidence?.kind==='external',tuition:row.tuition,managedLms:!!lms,
      noticePhone:row.sheet_phone,paidAmount:row.paid_amount,paidOn:row.paid_date,
    }:row.previous_entry
    await db.query(`UPDATE regular27.roster_jobs SET state='pending',attempts=0,next_try=now(),
      previous_entry=$2,synced_at=NULL WHERE registration_id=$1`,[id,before?JSON.stringify(before):null])
    return {ok:true,duplicate:false}
  })
  // The hold must commit even when the edit itself is declined.
  if('held' in result)throw new EditError(result.message+' 첫 안내 발송을 보류했습니다. 번호 정정 후 첫 안내를 다시 허용해 주세요.')
  return result
}

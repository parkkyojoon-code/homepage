import {createHash} from 'node:crypto'
import {isDeepStrictEqual} from 'node:util'
import {z} from 'zod'
import {automationTransaction} from '../daechion/automation-store'
import type {LedgerClient} from '../daechion/ledger'
import {EditError} from './admin-edits'
import {closedEditSchema,studentSchema} from './policy'

// Only the most recent, independently verified unpaid closure can represent
// a student for a new application. Do not edit any bill or frozen web quote.
async function eligible(db:LedgerClient) {
  const recovery=(await db.query("SELECT to_regclass('regular27.bill_actions') IS NOT NULL AS present")).rows[0].present
  const alternative=recovery ? `OR EXISTS (SELECT FROM regular27.bill_actions a
    WHERE a.registration_id=r.id AND (
      (a.action='cancel' AND b.registration_id IS NULL) OR
      (a.action='unissued' AND a.bill_id=b.bill_id AND NOT b.observed AND b.phase='uncertain'
        AND b.reason='read_failed' AND b.paid_at IS NULL AND b.sent_at IS NULL AND b.check_token IS NULL)))` : ''
  return `SELECT r.id,r.edit_version AS version,r.student_key,
  jsonb_build_object('name',s.name,'studentPhone',s.student_phone,'guardianPhone',s.guardian_phone) AS student
  FROM regular27.registrations r JOIN regular27.students s USING(student_key)
  LEFT JOIN regular27.bills b ON b.registration_id=r.id
  WHERE r.id=$1 AND r.source='web' AND r.state='closed'
    AND NOT s.preexisting AND r.paid_amount IS NULL AND r.paid_on IS NULL AND r.confirmed_at IS NULL
    AND ((b.phase='review' AND b.reason='destroyed' AND b.paid_at IS NULL AND b.check_token IS NULL
      AND b.checked_at IS NOT NULL AND b.next_check IS NULL AND EXISTS (
        SELECT FROM regular27.bill_closures c WHERE c.registration_id=r.id AND c.bill_id=b.bill_id AND c.state='closed'))
      ${alternative})
    AND NOT EXISTS (SELECT 1 FROM regular27.registrations other
      WHERE other.student_key=r.student_key AND other.id<>r.id
        AND (other.state<>'closed' OR other.created_at>=r.created_at))
    AND NOT EXISTS (SELECT 1 FROM regular27.lms_jobs WHERE registration_id=r.id)
    AND NOT EXISTS (SELECT 1 FROM regular27.roster_jobs WHERE registration_id=r.id)`
}

const unavailable='미납 종결 후 새 접수가 없는 마지막 신청만 정정할 수 있습니다.'
export async function closedDetails(db:LedgerClient,id:string) {
  if(!z.uuidv4().safeParse(id).success)throw new EditError('신청 번호를 확인해 주세요.',400)
  const {rows:[row]}=await db.query(await eligible(db),[id])
  if(!row)throw new EditError(unavailable)
  return {id:row.id,version:row.version,student:row.student}
}

export async function correctClosed(db:LedgerClient,key:string,raw:unknown) {
  const parsed=closedEditSchema.safeParse(raw)
  if(!z.uuidv4().safeParse(key).success || !parsed.success)
    throw new EditError('본인 확인, 연락처, 확인자와 정정 사유를 확인해 주세요.',400)
  const {id,version,student,checkedBy,reason}=parsed.data
  const fingerprint=createHash('sha256').update(JSON.stringify(parsed.data)).digest('hex')
  return automationTransaction(db,async()=>{
    const locked=await db.query('SELECT 1 FROM regular27.intake WHERE singleton AND roster_imported_at IS NOT NULL FOR UPDATE')
    if(!locked.rows.length)throw new EditError('정규반 명단 연결을 확인해 주세요.',503)
    const {rows:[prior]}=await db.query('SELECT fingerprint FROM regular27.admin_edits WHERE request_key=$1',[key])
    if(prior) {
      if(prior.fingerprint!==fingerprint)throw new EditError('이전 요청과 내용이 다릅니다.')
      return {ok:true,duplicate:true}
    }
    const {rows:[row]}=await db.query(await eligible(db)+' FOR UPDATE OF r,s',[id])
    if(!row||row.version!==version)throw new EditError(unavailable+' 신청 정보를 다시 확인해 주세요.')
    const original=studentSchema.parse(row.student)
    if(isDeepStrictEqual(student,original))throw new EditError('정정할 내용이 없습니다.',400)
    if(original.name!==student.name && original.studentPhone!==student.studentPhone)
      throw new EditError('이름과 학생 번호를 동시에 바꿀 수 없습니다. 학생 본인과 기존 신청을 대조해 주세요.')
    const collision=await db.query(`SELECT 1 FROM regular27.students WHERE student_key<>$1 AND
      (student_phone IN ($2,$3) OR guardian_phone IN ($2,$3)
       OR (student_phone IS NULL AND replace(name,' ','')=replace($4,' ','')))`,
      [row.student_key,student.studentPhone,student.guardianPhone,student.name])
    if(collision.rows.length)throw new EditError('다른 학생의 등록 정보와 겹칩니다. 기존 명단을 확인해 주세요.')
    await db.query(`INSERT INTO regular27.admin_edits
      (request_key,registration_id,version,fingerprint,checked_by,reason,previous_data,new_data)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[key,id,version+1,fingerprint,checkedBy,reason,
        JSON.stringify({student:original}),JSON.stringify({student,identityChecked:true})])
    await db.query('UPDATE regular27.students SET name=$2,student_phone=$3,guardian_phone=$4 WHERE student_key=$1',
      [row.student_key,student.name,student.studentPhone,student.guardianPhone])
    await db.query('UPDATE regular27.registrations SET edit_version=edit_version+1 WHERE id=$1',[id])
    return {ok:true,duplicate:false}
  })
}

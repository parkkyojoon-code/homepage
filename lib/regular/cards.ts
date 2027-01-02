import type {LedgerClient} from '../daechion/ledger'
import {automationTransaction} from '../daechion/automation-store'
import type {CardStudent,CardResult} from './card-reader'
import {requireRoster} from './discord-store'
import {isExtraProductId} from './public'

type ReadCards=(students:CardStudent[],sections:unknown)=>Promise<Map<string,CardResult>>

// Use a dedicated connection and a nonblocking session lock across the two
// Sheets GETs, never an open transaction while waiting on the network.
export async function syncCards(db:LedgerClient,sheetId:string,read:ReadCards) {
  await requireRoster(db,sheetId)
  const {rows:[lock]}=await db.query("SELECT pg_try_advisory_lock(hashtext('regular27.card_sync')) AS acquired")
  if (!lock?.acquired) return 'busy'
  try {
    // The card roster also includes students whose Discord linking was paused.
    const studentsQuery=`SELECT e.registration_id,r.student_key,r.class_id,r.class_label,r.mode,
      r.section->>'productId' AS product_id,r.section->>'productName' AS product_name,
      s.name,s.student_phone,s.guardian_phone FROM regular27.card_board e
      JOIN regular27.registrations r ON r.id=e.registration_id
      JOIN regular27.students s ON s.student_key=r.student_key`
    const {rows}=await db.query(studentsQuery+' ORDER BY r.student_key')
    if (!rows.length) return 'empty'
    const students=rows.map((r):CardStudent=>({
      studentKey:String(r.student_key),name:String(r.name),studentPhone:String(r.student_phone),
      guardianPhone:r.guardian_phone as string|null,classId:String(r.class_id),mode:r.mode as CardStudent['mode'],
      classLabel:r.product_name && String(r.class_label).startsWith(r.product_name+' · ')
        ? String(r.class_label).slice(String(r.product_name).length+3) : String(r.class_label),
      ...(isExtraProductId(r.product_id) && {productId:r.product_id}),
    }))
    const {rows:[offer]}=await db.query("SELECT offer->'sections' AS sections,offer->>'revision' AS revision FROM regular27.intake WHERE singleton")
    const ids=[...new Set(students.flatMap(s=>s.productId?[s.productId]:[]))]
    const extra=async (lock:boolean)=>ids.length ? (await db.query(`SELECT product_id,
      offer->'sections' AS sections,offer->>'revision' AS revision FROM regular27.products
      WHERE product_id=ANY($1::text[]) ORDER BY product_id`+(lock?' FOR SHARE':''),[ids])).rows : []
    const products=await extra(false)
    if(products.length!==ids.length)throw Error('MISSING_PRODUCT')
    const results=await read(students,products.length
      ? [...(Array.isArray(offer?.sections)?offer.sections:[]),...products.flatMap(row=>row.sections)] : offer?.sections)
    if (results.size!==rows.length) throw Error('INCOMPLETE_CARD_READ')
    const checks=rows.map(r=>{
      const result=results.get(String(r.student_key))
      if (!result||(r.mode==='offline')!==(result.shipping==='pickup')) throw Error('INVALID_CARD_RESULT')
      // Only derived values go to Postgres. Do not spread the provider response.
      return {registration_id:r.registration_id,status:result.status,shipping:result.shipping,reason:result.reason}
    })
    await automationTransaction(db,async()=>{
      await requireRoster(db,sheetId)
      const {rows:[latest]}=await db.query("SELECT offer->>'revision' AS revision FROM regular27.intake WHERE singleton FOR SHARE")
      if (latest?.revision!==offer?.revision) throw Error('CARD_OFFER_CHANGED')
      const updated=await extra(true)
      if(updated.length!==products.length||products.some((p,i)=>p.product_id!==updated[i].product_id||p.revision!==updated[i].revision))
        throw Error('CARD_OFFER_CHANGED')
      // Do not apply an old match after a staff correction during a slow read.
      const current=await db.query(studentsQuery+' WHERE e.registration_id=ANY($1::uuid[]) ORDER BY r.student_key FOR SHARE OF r,s',
        [rows.map(r=>r.registration_id)])
      if (current.rows.length!==rows.length||rows.some((r,i)=>Object.keys(r).some(k=>r[k]!==current.rows[i][k])))
        throw Error('CARD_REGISTRATION_CHANGED')
      await db.query(`INSERT INTO regular27.card_checks(registration_id,status,shipping,reason)
        SELECT c.* FROM jsonb_to_recordset($1::jsonb) AS c(registration_id uuid,status text,shipping text,reason text)
        JOIN regular27.card_board e ON e.registration_id=c.registration_id
        ON CONFLICT(registration_id) DO UPDATE SET status=excluded.status,shipping=excluded.shipping,
          reason=excluded.reason,checked_at=now()`,[JSON.stringify(checks)])
      await db.query('UPDATE regular27.card_sync SET failed=false WHERE singleton')
    })
    return 'checked'
  } catch {
    await db.query('UPDATE regular27.card_sync SET failed=true WHERE singleton')
    throw Error('CARD_SYNC_UNCONFIRMED')
  } finally {
    await db.query("SELECT pg_advisory_unlock(hashtext('regular27.card_sync'))")
  }
}

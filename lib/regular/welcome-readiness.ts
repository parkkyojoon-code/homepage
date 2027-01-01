import {createHash} from 'node:crypto'
import type {LedgerClient} from '../daechion/ledger'

type Target = {origin:string;sheetId:string;notionUrl:string}
const digest=(parts:string[])=>createHash('sha256').update(JSON.stringify(parts)).digest('base64url')

// Compare deployments without sending IDs, links, student data or credentials.
// These checksums are not credentials and confer no authority to write anything.
export function guideVersion({origin,sheetId,notionUrl}:Target) {
  // A legacy worker would send to the student even if another recipient was
  // selected. Require both sides of a rolling deployment to know about it.
  return digest(['regular27-welcome-v3-admin-recipient',origin,sheetId,notionUrl])
}

export async function rosterVersion(db:LedgerClient,sheetId:string) {
  const {rows:[row]}=await db.query(`SELECT current_database() AS db,
    extract(epoch FROM roster_imported_at)::text AS imported FROM regular27.intake
    WHERE singleton AND roster_file=$1 AND roster_imported_at IS NOT NULL`,[sheetId])
  if (!row?.imported || !row.db) throw Error('WELCOME_WEB_NOT_READY')
  return digest([sheetId,String(row.db),String(row.imported)])
}

export async function verifyWelcomeWeb(db:LedgerClient,target:Target,request:typeof fetch,reissue=false) {
  try {
    const response=await request(target.origin+'/api/regular/discord',{
      method:'POST',headers:{Origin:target.origin,'Content-Type':'application/json',...(reissue?{'X-Regular-Reissue':'1'}:{})},
      body:JSON.stringify({action:'readiness',guide:guideVersion(target),roster:await rosterVersion(db,target.sheetId)}),
      cache:'no-store',credentials:'omit',redirect:'error',signal:AbortSignal.timeout(6000),
    })
    if (response.status===204 && response.headers.get('X-Regular-Welcome')==='ready-v1' &&
        (!reissue||response.headers.get('X-Regular-Reissue')==='ready-v1')) return
  } catch { /* No origin, response body, or transport diagnostics in logs. */ }
  throw Error('WELCOME_WEB_NOT_READY')
}

import {createHash} from 'node:crypto'
import type {LedgerClient} from '../daechion/ledger'
import type {DiscordView} from './discord-contract'
import {safeCardUrl,safeNotionUrl} from './welcome-links'
import {noticePhoneSql} from './notice-recipient'

type Row=Record<string,unknown>
const reasons:Record<string,string>={
  identity:'학생 이름과 본인·보호자 연락처를 대조해 주세요.',
  duplicate:'일치하는 응답이 여러 건입니다. 학생과 제출 내역을 확인해 주세요.',
  class:'학생카드의 수업 지역과 등록 반을 대조해 주세요.',
  invalid:'응답의 제출 시각이나 입력 형식을 확인해 주세요.',
}
const date=(value:unknown)=>value?new Date(value as string).toISOString():null

export async function withFollowupBoard(db:LedgerClient,registrations:Row[]) {
  // The view can flag a stale check only after the reader has written one.
  // Until then use the actual confirmation time, not the payment or application date.
  const recovered=(await db.query("SELECT to_regclass('regular27.welcome_recovery') IS NOT NULL AS ready")).rows[0]?.ready
  const {rows}=await db.query(`SELECT c.*,d.generation,w.finished_at,w.reserved_at,
    ${recovered?'guide.state':'NULL'} AS guide_state,
    (c.checked_at IS NULL AND r.confirmed_at<=now()-interval '15 minutes') AS first_check_overdue,
    right(${noticePhoneSql},4) AS notice_suffix,
    CASE ${recovered?`WHEN guide.state='delivered' THEN 'restored'
      WHEN guide.state IS NOT NULL THEN 'review'`:''}
         WHEN w.state='sending' AND w.reserved_at<=now()-interval '2 minutes' THEN 'review'
         WHEN w.state IS NOT NULL THEN w.state
         WHEN d.registration_id IS NOT NULL THEN 'manual' ELSE 'waiting' END AS delivery
    FROM regular27.card_board c
    JOIN regular27.registrations r ON r.id=c.registration_id
    JOIN regular27.students s ON s.student_key=r.student_key
    LEFT JOIN regular27.discord_links d USING(registration_id)
    LEFT JOIN regular27.welcome_messages w USING(registration_id)
    ${recovered?'LEFT JOIN regular27.welcome_recovery guide USING(registration_id)':''}`)
  const index=new Map(rows.map(r=>[r.registration_id,r]))
  return registrations.map(r=>{
    const info=index.get(r.id)
    if (!info) return r
    const discord=r.discord as Row|undefined
    return {...r,...(discord&&info.delivery==='sending'?{discord:{...discord,canIssue:false}}:{}),
      card:{status:info.status,shipping:info.shipping,checkedAt:date(info.checked_at),
        issue:info.first_check_overdue?'수강 확정 후 15분이 지났지만 학생카드를 한 번도 조회하지 못했습니다. 학생카드 자동 조회와 설문 원본을 확인해 주세요.':
          info.delayed?'응답 조회가 지연되고 있습니다. 재작성을 요청하기 전에 원본을 확인해 주세요.':
          reasons[String(info.reason)]??null},
      welcome:{status:info.delivery,recipientLast4:info.notice_suffix,at:date(info.finished_at??info.reserved_at),
        issue:info.guide_state==='needed'?'첫 안내 전송 실패. 연결 전 학생이 링크를 재요청하면 노션·대치온 안내도 포함됩니다. 이미 연결됐다면 두 주소를 직접 안내해 주세요.':
          info.guide_state==='pending'?'전체 안내를 포함한 재발급 결과를 확인 중입니다.':
          info.guide_state==='delivered'?null:
          info.delivery==='review'?'솔라피 접수 내역과 노션·대치온 안내 수신 여부를 확인해 주세요. 결과가 불분명하면 전체 안내를 자동 재발송하지 않습니다.':
          Number(info.generation)>1?'첫 안내 링크가 만료되거나 재발급되었습니다. 현재 연결 상태를 확인해 주세요.':null}}
  })
}

export interface FollowupOptions { followup?:boolean;cardUrl?:string;notionUrl?:string }
// Derive the target exclusively from the verified browser session. The public
// page never receives contact information, addresses or internal review reasons.
export async function studentFollowup(db:LedgerClient,session:string,view:DiscordView,options:FollowupOptions):Promise<DiscordView> {
  if (!options.followup) return view
  const notionUrl=safeNotionUrl(options.notionUrl)
  const cardUrl=safeCardUrl(options.cardUrl)
  const base=notionUrl?{...view,notionUrl}:view
  try {
    const {rows:[row]}=await db.query(`SELECT c.status,c.shipping FROM regular27.discord_sessions s
      JOIN regular27.discord_links d USING(registration_id,generation)
      JOIN regular27.card_board c USING(registration_id)
      WHERE s.session_hash=$1 AND s.expires_at>now() AND
      ((s.authorized AND s.candidate_id=d.discord_id) OR
       (NOT s.authorized AND d.token_hash IS NOT NULL AND d.expires_at>now()))`,
      [createHash('sha256').update(session).digest('base64url')])
    if (!row) return base
    const card={status:row.status,shipping:row.shipping} as DiscordView['card']
    return {...base,card,...(cardUrl&&card?.status==='missing'?{cardUrl}:{})}
  } catch { return base } // A missing migration must never break Discord.
}

import type { AdminPorts } from './admin-http'

const channelLabels={
  welcome:'학생 첫 안내', reissue:'디스코드 링크 재발급',
  registration:'운영 알림 · 등록 완료', error:'운영 알림 · 처리 오류',
}
const stages=new Map([
  ['billing','청구서 발송'],['payment','결제 확인'],['lms','대치온 등록'],
  ['tag','대치온 태그'],['welcome','학생 첫 안내'],['discord','디스코드 연결'],
  ['reissue','링크 재발급'],['cards','학생카드'],['cardSync','학생카드 동기화'],['roster','명단 반영'],
])
type Issue = {
  student_key:string; channel:keyof typeof channelLabels; stage:string; sent_at:Date|string
  state:'failed'|'timeout'|'unconfirmed'
}
export type DeliveryBoard={
  healthy:boolean
  lookupDenied:boolean
  lastSeen:string|null
  issues:{studentKey:string; message:string; sentAt:string; state:Issue['state']}[]
}

const json=(body:unknown,status=200)=>Response.json(body,{status,headers:{
  'Cache-Control':'private, no-store','X-Robots-Tag':'noindex, nofollow',
}})

export async function deliveryBoard(ports:Pick<AdminPorts,'enabled'|'authed'|'run'>) {
  try {
    if(!ports.enabled)return json({error:'정규반 등록을 준비 중입니다.'},404)
    if(!await ports.authed())return json({error:'관리자 로그인이 필요합니다.'},401)
    const data=await ports.run(async db=>{
      const {rows:[monitor]}=await db.query<{healthy:boolean|null;seen_at:Date|string|null;lookup_denied:boolean}>(`
        SELECT seen_at,lookup_denied,seen_at>=now()-interval '3 minutes' AS healthy
        FROM regular27.delivery_monitor WHERE singleton`)
      const {rows}=await db.query<Issue>(`SELECT student_key,channel,stage,sent_at,state
        FROM regular27.delivery_board ORDER BY sent_at DESC,student_key,channel`)
      return {
        healthy:monitor.healthy===true && !monitor.lookup_denied,
        lookupDenied:monitor.lookup_denied,
        lastSeen:monitor.seen_at ? new Date(monitor.seen_at).toISOString():null,
        issues:rows.map(r=>({
          studentKey:r.student_key, state:r.state, sentAt:new Date(r.sent_at).toISOString(),
          message:channelLabels[r.channel]+(r.channel==='error' && stages.has(r.stage)?' · '+stages.get(r.stage):''),
        })),
      } satisfies DeliveryBoard
    })
    return json(data)
  } catch { return json({error:'알림톡 발송 결과를 확인할 수 없습니다.'},503) }
}

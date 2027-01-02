'use client'

import { useRouter } from 'next/navigation'
import { useEffect, useState } from 'react'
import type { DeliveryBoard } from '@/lib/regular/delivery-admin'
import { watchVisibleStatus } from '@/lib/regular/visible-status'

const label={failed:'전송 실패', timeout:'15분 이상 결과 미확인', unconfirmed:'접수 미확인'}
const formatter=new Intl.DateTimeFormat('ko-KR',{
  timeZone:'Asia/Seoul', month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23',
})
const time=(value:string)=>formatter.format(new Date(value))

export default function DeliveryIssues(){
  const router=useRouter()
  const [board,setBoard]=useState<DeliveryBoard>()
  const [unavailable,setUnavailable]=useState(false)

  useEffect(()=>{
    let active:AbortController|undefined
    async function refresh(){
      if(active)return
      const controller=new AbortController()
      active=controller
      const timer=window.setTimeout(()=>controller.abort(),15000)
      try {
        const res=await fetch('/api/admin/regular/deliveries',{
          cache:'no-store',redirect:'error', signal:controller.signal,
        })
        if(res.status===401)return router.replace('/admin')
        if(!res.ok)throw Error()
        const result:DeliveryBoard=await res.json()
        controller.signal.throwIfAborted()
        setBoard(result)
        setUnavailable(false)
      } catch { if(active===controller)setUnavailable(true) }
      finally { window.clearTimeout(timer); active=undefined }
    }
    void refresh()
    const stop=watchVisibleStatus(()=>{void refresh()},{intervalMs:60000})
    return ()=>{ stop(); active?.abort(); active=undefined }
  },[router])

  if(!unavailable && (!board || (board.healthy && !board.issues.length)))return null
  return <section aria-label="알림톡 발송 점검">
    {unavailable && <p role="alert">알림톡 발송 결과를 불러오지 못했습니다. 솔라피에서 최근 발송 내역을 확인해 주세요.</p>}
    {!unavailable && board?.lookupDenied && <p role="alert">솔라피가 발송 결과 조회를 거부했습니다. API 인증 설정과 조회 권한을 확인해 주세요.</p>}
    {!unavailable && board && !board.healthy && !board.lookupDenied && <p role="alert">{board.lastSeen
      ? '알림톡 발송 결과 조회가 3분 넘게 멈춰 있습니다. 마지막 확인 '+time(board.lastSeen)
      : '알림톡 발송 결과 조회 서버의 첫 연결을 기다리고 있습니다.'}</p>}
    {board && board.issues.length>0 && <details>
      <summary>{unavailable?'이전 조회 · ':''}알림톡 발송 문제 이력 {board.issues.length}건</summary>
      <p>아래 관리번호로 학생을 찾고, 솔라피 내역과 이후 안내 여부를 확인해 주세요. 같은 알림톡을 자동으로 다시 보내지 않습니다.</p>
      <ul>{board.issues.map((item,i)=><li key={[item.studentKey,item.sentAt,i].join('-')}>
        <strong>{item.studentKey}</strong>
        <span>{item.message}</span>
        <span className="state">{label[item.state]}</span>
        <time dateTime={item.sentAt}>{time(item.sentAt)}</time>
      </li>)}</ul>
    </details>}
    <style jsx>{`
      section { margin-top:12px; padding:16px 24px; border:1px solid #ffbb7154; border-radius:16px; background:#ffbd7108; }
      [role=alert],summary,.state { color:#ffce94; }
      summary { cursor:pointer; font-size:16px; font-weight:650; }
      summary:focus-visible { outline:2px solid #76abff; outline-offset:3px; }
      p,ul { color:#c8d4e5; font-size:14px; }
      p+details,summary+p,ul { margin-top:10px; }
      ul { list-style:none; padding:0; max-height:18rem; overflow:auto; }
      li { display:flex; flex-wrap:wrap; gap:6px 16px; padding:10px 0; border-top:1px solid #ffffff26; }
      time { margin-left:auto; }
      @media(max-width:640px) { section { padding:14px 16px; } }
    `}</style>
  </section>
}

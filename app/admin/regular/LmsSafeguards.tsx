'use client'

import {useEffect,useState} from 'react'
import type {LmsBoard} from '@/lib/regular/lms-safeguards-admin'
import {watchVisibleStatus} from '@/lib/regular/visible-status'

const path='/api/admin/regular/lms-safeguards'
const formatter=new Intl.DateTimeFormat('ko-KR',{
  timeZone:'Asia/Seoul',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23',
})
export default function LmsSafeguards({onRefresh}:{onRefresh?:()=>void}) {
  const [items,setItems]=useState<LmsBoard>([])
  const [busy,setBusy]=useState(false)
  const [failed,setFailed]=useState(false)
  const [message,setMessage]=useState('')
  const [version,refresh]=useState(0)
  useEffect(()=>{
    let active:AbortController|undefined
    async function reload() {
      if(active)return
      const controller=new AbortController()
      active=controller
      const timer=window.setTimeout(()=>controller.abort(),15000)
      try {
        const res=await fetch(path,{signal:controller.signal,cache:'no-store',redirect:'error'})
        if(!res.ok)throw Error()
        const data:LmsBoard=await res.json()
        controller.signal.throwIfAborted()
        setItems(data)
        setFailed(false)
      } catch {if(active===controller)setFailed(true)}
      finally {window.clearTimeout(timer);active=undefined}
    }
    void reload()
    const stop=watchVisibleStatus(()=>{void reload()},{intervalMs:30000})
    return ()=>{stop();active?.abort();active=undefined}
  },[version])
  async function change(item:LmsBoard[number]) {
    if (!item.action || busy || failed) return
    const {id,binding,lastAction,action}=item
    const checkedBy=window.prompt('확인자 이름을 입력해 주세요.')?.trim()
    if (!checkedBy || !window.confirm(item.studentKey+' · '+item.classLabel+'\n'+
        (action==='retry'?'수납 내역과 학생, 대치온 계정, 강의 권한을 대조하셨나요? 학생과 수납 정보를 다시 확인하고 미완료 단계만 재개합니다.':
        action==='pause'?'대치온 계정 생성과 자동 수강 등록을 중지할까요?':
        '현재 수납 내역, 학생 정보와 수강 반을 다시 확인했나요? 앞으로 24시간 동안 대치온 자동 등록을 허용합니다.'))) return
    setBusy(true)
    try {
      const res=await fetch(path,{method:'POST',redirect:'error',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({id,binding,lastAction,action,checkedBy,confirmed:true})})
      const data=await res.json()
      setMessage(res.ok ? item.studentKey+(action==='retry'?' 등록 재검사를 요청했습니다.':action==='pause'?' 자동 등록을 중지했습니다.':' 수납을 재확인했습니다.') :
        data.error??'로그인 상태를 확인해 주세요.')
    } catch {setMessage('처리 결과를 받지 못했습니다. 다시 조회해 주세요.')}
    finally {setBusy(false);refresh(v=>v+1);onRefresh?.()}
  }
  if(!items.length&&!failed&&!message)return null
  return <section aria-label="대치온 처리 점검">
    {failed&&<p role="alert">대치온 사전 점검과 직접 등록 대기 내역을 불러오지 못했습니다.</p>}
    {message&&<p role="status">{message}</p>}
    <details>
      <summary>대치온 점검 · 등록 대기 및 재개 {items.length}건</summary>
      <p>청구 전 학생 정보가 다르면 대치온에서 계정을 대조해 주세요. 신청서가 잘못됐다면 미발송 신청을 종결한 뒤 다시 신청해 주세요. 직접 등록은 24시간이 지나면 수납 재확인이 필요합니다. 자동 등록 중지 시 기존 권한과 학생 안내는 유지됩니다.</p>
      <button type="button" disabled={busy} onClick={()=>refresh(v=>v+1)}>다시 조회</button>
      <ul>{items.map(item=><li key={item.id}>
        <strong>{item.studentKey} · {item.classLabel}</strong>
        <p>{item.message}</p>
        {item.holds.map((h,i)=><p key={i}>{h.kind==='missing'?'기존 주문 DB 연결을 점검해 주세요.':<>
          {h.contact==='guardian'?'보호자':'학생'} 번호 · {h.kind==='order'?'일괄 주문':'단건 신청'} {h.ref}
          {h.heldSince&&' · '+formatter.format(new Date(h.heldSince))}
          {h.overdue?' · 기존 주문의 계정 생성 여부를 대조해 주세요.':' · 처리 중으로 잠시 후 다시 확인합니다.'}
        </>}</p>)}
        {item.action?<button type="button" disabled={busy||failed} onClick={()=>void change(item)}>
          {item.action==='retry'?'학생·수납 대조 후 등록 재개':item.action==='pause'?'자동 등록 중지':'수납 재확인 후 재개'}
        </button>:item.source==='onsite'&&<p>이미 시작된 작업은 대치온 계정과 권한을 직접 대조해 주세요.</p>}
      </li>)}</ul>
    </details>
    <style jsx>{`
      section{margin-top:12px;padding:16px 24px;border:1px solid #ffbb7154;border-radius:16px;background:#ffbd7108}
      summary,[role=alert]{color:#ffce94}
      summary{cursor:pointer;font-weight:650}
      p,ul{font-size:14px;color:#c8d4e5;line-height:1.6;margin:8px 0}
      ul{list-style:none;padding:0;max-height:22rem;overflow:auto}
      li{padding:12px 0;border-top:1px solid #ffffff26;overflow-wrap:anywhere}
      button{color:#d5e6fc;border:1px solid #76abff70;border-radius:8px;background:#14263e;padding:6px 12px;cursor:pointer}
      button:disabled{opacity:.5}
      @media(max-width:640px){section{padding:14px 16px}}
    `}</style>
  </section>
}

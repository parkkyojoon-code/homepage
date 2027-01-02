'use client'

import {useRef,useState,type FormEvent} from 'react'

type Props={
  registrationId:string
  billId:string
  state:'available'|'queued'|'retry'|'blocked'
  onRefresh:()=>void
}
export default function BillClosure({registrationId,billId,state,onRefresh}:Props){
  const [error,setError]=useState('')
  const [saving,setSaving]=useState(false)
  const [pending,setPending]=useState(false)
  const busy=useRef(false)
  const previous=useRef<{data:string;key:string}|null>(null)

  async function submit(e:FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if(busy.current)return
    const data=new FormData(e.currentTarget)
    const fields={registrationId,billId,checkedBy:String(data.get('checkedBy')).trim(),
      reason:String(data.get('reason')).trim(),confirmedUnpaid:data.get('unpaid')==='on'}
    if(!fields.checkedBy || !fields.reason || !fields.confirmedUnpaid)
      return setError('미수납 확인, 확인자와 사유를 모두 입력해 주세요.')
    if(!window.confirm('청구번호 '+billId+'의 미수납 파기 내역을 다시 조회합니다. 파기가 확인되면 기존 신청을 종결하고 재신청을 허용할까요?'))return
    busy.current=true
    setSaving(true)
    setError('')
    try {
      const fingerprint=JSON.stringify(fields)
      if(previous.current?.data!==fingerprint) previous.current={data:fingerprint,key:crypto.randomUUID()}
      const res=await fetch('/api/admin/regular/bill-closure',{
        method:'POST',cache:'no-store',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({...fields,requestKey:previous.current.key}),
      })
      const reply=await res.json()
      if(!res.ok || !reply.accepted)setError(reply.error || '종결 요청 결과를 확인해 주세요.')
      else {
        setPending(true)
        previous.current=null
      }
      onRefresh()
    } catch {
      setError('처리 결과를 확인하지 못했습니다. 목록을 갱신해 확인해 주세요.')
    } finally {
      busy.current=false
      setSaving(false)
    }
  }
  return <div className="closure">
    {state==='blocked' ? <p role="alert">재조회 결과가 미수납 파기와 일치하지 않습니다. 추가 청구 전에 수납·환불 내역을 대조해 주세요.</p>
      : state==='queued' || (pending && state==='available') ? <p role="status">
        파기 내역 재조회 요청을 접수했습니다. 신청 종결 표시를 확인한 뒤 재신청해 주세요.{' '}
        <button type="button" onClick={onRefresh}>결과 확인</button>
      </p> : <details>
        <summary>{state==='retry'?'재조회 불가 · 파기 내역 다시 확인':'미납 파기 신청 종결'}</summary>
        <p>결제선생에서 이미 파기한 청구서만 처리합니다. 기존 기록은 남고 자동으로 재청구하지 않습니다.</p>
        <form onSubmit={submit}>
          <label><input type="checkbox" name="unpaid" required/> 결제선생에서 청구번호와 파기 상태를 대조했고 수납·환불 이력이 없음을 확인했습니다.</label>
          <label>확인자<input type="text" name="checkedBy" required maxLength={60}/></label>
          <label>종결 사유<input type="text" name="reason" required maxLength={240} placeholder="예) 청구 수신 번호 정정"/></label>
          {error && <p role="alert">{error}</p>}
          <button type="submit" disabled={saving}>{saving?'요청 중…':'재조회 후 종결 요청'}</button>
        </form>
      </details>}
    <style jsx>{`
      .closure { grid-column:1 / -1; font-size:14px; color:#e6ebf4; line-height:1.6; }
      summary { cursor:pointer; color:#ffcf85; font-weight:650; }
      form { display:grid; gap:12px; margin-top:12px; max-width:540px; }
      input[type=text] { display:block; width:100%; margin-top:4px; padding:10px; color:white; font:inherit;
        border:1px solid #ffffff30; border-radius:10px; background:#0b111c; }
      button { cursor:pointer; font:inherit; padding:9px 14px; border:1px solid #ffffff30;
        background:#0b111c; border-radius:10px; color:white; font-weight:650; }
      [role=alert] { color:#ffa7a0; }
    `}</style>
  </div>
}

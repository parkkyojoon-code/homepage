'use client'

import {useEffect,useState,type FormEvent} from 'react'
import type {BillAction,BillingRecoveryBoard} from '@/lib/regular/billing-recovery-admin'
import {watchVisibleStatus} from '@/lib/regular/visible-status'

const path='/api/admin/regular/billing-recovery'
const label={
  pause:'청구 보류',resume:'확인 후 발송 재개',cancel:'청구 전 신청 종결',
  reread:'기존 청구번호 재조회',unissued:'미발급 확인 후 종결',verify_destroyed:'파기 재대조 후 종결 요청',
}
const description={
  pause:'청구서 발송을 중지합니다.',
  resume:'학생의 신청 의사, 수납 여부, 수신 번호와 금액을 대조했습니다. 대치온 점검을 통과하면 24시간 동안 청구서 발송을 허용합니다.',
  cancel:'청구 전 신청을 종결하고 같은 학생의 새 신청을 허용합니다. 원래 접수 기록은 보존됩니다.',
  reread:'같은 청구번호를 다시 조회합니다. 새 청구서는 발송하지 않습니다. 수납이 확인되면 자동 등록이 진행됩니다.',
  unissued:'결제선생에서 사업장·청구번호·수신 번호를 직접 확인했습니다. 청구서가 발급되지 않았고 수납·환불도 없음을 확인했습니다. 이 신청을 종결하고 재신청을 허용합니다.',
  verify_destroyed:'결제선생에서 해당 청구서 파기와 수납·환불 이력 없음을 재확인했습니다. 작업자가 파기를 재조회해 일치할 때만 신청을 종결합니다.',
}
const status={
  waiting:'청구 전 대기',paused:'담당자 보류',stale:'접수 24시간 경과 또는 정보 변경',
  unresolved:'조회 지연 · 미발급으로 단정하지 마세요.',time:'승인 시각 확인 필요',conflict:'파기 상태와 미납 응답이 다릅니다.',
}
const date=new Intl.DateTimeFormat('ko-KR',{timeZone:'Asia/Seoul',month:'numeric',day:'numeric',
  hour:'2-digit',minute:'2-digit',hourCycle:'h23'})
type Choice={item:BillingRecoveryBoard[number];action:BillAction}

export default function BillingRecovery({onRefresh}:{onRefresh:()=>void}) {
  const [items,setItems]=useState<BillingRecoveryBoard>([])
  const [failed,setFailed]=useState(false)
  const [busy,setBusy]=useState(false)
  const [choice,select]=useState<Choice|null>(null)
  const [message,notify]=useState('')
  const [version,refresh]=useState(0)
  useEffect(()=>{
    if (choice) return
    let active:AbortController|undefined
    async function load() {
      if(active)return
      const current=new AbortController()
      active=current
      const timer=window.setTimeout(()=>current.abort(),15000)
      try {
        const result=await fetch(path,{signal:current.signal,cache:'no-store',redirect:'error'})
        if(!result.ok)throw Error()
        const data:BillingRecoveryBoard=await result.json()
        current.signal.throwIfAborted()
        setItems(data)
        setFailed(false)
      } catch {if(active===current)setFailed(true)}
      finally {window.clearTimeout(timer);active=undefined}
    }
    void load()
    const stop=watchVisibleStatus(()=>{void load()},{intervalMs:30000})
    return ()=>{stop();active?.abort();active=undefined}
  },[version,choice])
  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault()
    if(!choice || busy || failed)return
    const form=new FormData(event.currentTarget)
    const {action,item}=choice
    const {registrationId,billId,binding,lastAction,checkedAt}=item
    const body={registrationId,billId,binding,lastAction,checkedAt,requestKey:crypto.randomUUID(),
      checkedBy:form.get('checkedBy'),reason:form.get('reason'),confirmed:form.has('confirmed'),action,
      ...(action==='unissued'?{confirmedMissing:form.get('billId')}:{})}
    setBusy(true)
    try {
      const response=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify(body),cache:'no-store',redirect:'error',signal:AbortSignal.timeout(15000)})
      const data=await response.json()
      notify(response.ok&&data.ok ? item.studentKey+' · '+label[action]+
        (action==='reread'||action==='verify_destroyed'?' 접수. 잠시 후 결과를 다시 조회해 주세요.':' 처리했습니다.') :
        data.error??'관리자 로그인과 처리 상태를 확인해 주세요.')
    } catch {notify('저장 결과를 확인할 수 없습니다. 재시도 전에 최신 상태를 확인해 주세요.')}
    finally {setBusy(false);select(null);onRefresh()}
  }
  if(!items.length&&!failed&&!message)return null
  return <section aria-label="청구 보류와 재확인">
    {failed&&<p role="alert">청구 보류와 재확인 목록을 읽을 수 없습니다. 새로고침해 주세요.</p>}
    {message&&<p role="status">{message}</p>}
    <details>
      <summary>청구 전 대기·결제 재확인 {items.length}건</summary>
      <p>접수 후 24시간이 지나면 미발송 청구를 보류합니다. 재개한 신청도 24시간까지만 발송할 수 있습니다.</p>
      <button type="button" disabled={!!choice} onClick={()=>{refresh(n=>n+1);onRefresh()}}>다시 조회</button>
      <ul>{items.map(item=><li key={item.registrationId}>
        <strong>{item.name} · {item.studentKey} · {item.classLabel}</strong>
        <p>{date.format(new Date(item.createdAt))} 접수 · {item.total.toLocaleString('ko-KR')}원 · 청구 수신 끝 {item.suffix}</p>
        {item.billId&&<p>청구번호 {item.billId}</p>}
        <p>{status[item.status]}</p>
        {item.status==='unresolved'&&<p>발송 결과가 불분명하고 발급 기록이 없는 경우 접수된 발송 시도 후 15분이 지나면 재조회를 요청하세요. 재조회 후에도 발급 근거가 없을 때만 10분 이내에 미발급 종결을 검토할 수 있습니다.</p>}
        {choice?.item===item ? <form autoComplete="off" onSubmit={submit}>
          <b>{label[choice.action]}</b>
          <label>확인자<input name="checkedBy" type="text" required maxLength={60}/></label>
          <label>확인 근거와 사유<input name="reason" type="text" required maxLength={240}/></label>
          {choice.action==='unissued'&&<label>대조한 청구번호 20자리<input name="billId" type="text" inputMode="numeric" required pattern={item.billId??''}/></label>}
          <label><input type="checkbox" name="confirmed" required/> {description[choice.action]}</label>
          <div><button disabled={busy}>{busy?'처리 중…':label[choice.action]}</button>
          <button type="button" disabled={busy} onClick={()=>select(null)}>닫기</button></div>
        </form> : item.actions.map(action=><button type="button" key={action} disabled={!!choice||failed}
          onClick={()=>{notify('');select({item,action})}}>{label[action]}</button>)}
      </li>)}</ul>
    </details>
    <style jsx>{`
      section{margin-top:12px;padding:16px 24px;border:1px solid #ffbb7154;border-radius:16px;background:#ffbd7108}
      summary,[role=alert]{color:#ffce94}
      summary{cursor:pointer;font-weight:650}
      p,ul{font-size:14px;color:#c8d4e5;line-height:1.6;margin:8px 0}
      ul{list-style:none;padding:0;max-height:30rem;overflow:auto}
      li{padding:12px 0;border-top:1px solid #ffffff26;overflow-wrap:anywhere}
      form{display:grid;gap:10px;max-width:550px}
      input[type=text]{display:block;width:100%;margin-top:4px;padding:8px;color:white;font:inherit;border:1px solid #ffffff55;border-radius:8px;background:#0b111c}
      button{color:#d5e6fc;border:1px solid #76abff70;border-radius:8px;background:#14263e;padding:6px 12px;cursor:pointer;margin:4px 8px 4px 0}
      button:disabled{opacity:.5}
      @media(max-width:640px){section{padding:14px 16px}}
    `}</style>
  </section>
}

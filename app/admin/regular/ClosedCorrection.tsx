'use client'

import {useRef,useState,type FormEvent} from 'react'
import {displayPhone,type Student} from './registration-form'

type Closed={id:string;student:Student;version:number}
const endpoint='/api/admin/regular'

export default function ClosedCorrection({id,onRefresh}:{id:string;onRefresh:()=>void}){
  const [current,setCurrent]=useState<Closed|null>(null)
  const [message,setMessage]=useState('')
  const [busy,setBusy]=useState(false)
  const request=useRef<{body:string;key:string}|null>(null)

  async function load(){
    if(busy)return
    setBusy(true)
    setMessage('')
    try{
      const response=await fetch(endpoint+'?view=closed&id='+encodeURIComponent(id),
        {cache:'no-store',redirect:'error',signal:AbortSignal.timeout(12000)})
      const data=await response.json()
      if(!response.ok||data?.id!==id||!data.student)return setMessage(data?.error||'신청을 확인해 주세요.')
      setCurrent(data)
    }catch{setMessage('조회하지 못했습니다. 새로고침 후 다시 확인해 주세요.')}
    finally{setBusy(false)}
  }

  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault()
    if(!current||busy)return
    const fields=new FormData(event.currentTarget)
    const value=(name:string)=>String(fields.get(name)??'').trim()
    const student={name:value('name'),studentPhone:value('studentPhone'),guardianPhone:value('guardianPhone')||null}
    const body=JSON.stringify({id,action:'correctClosed',version:current.version,student,
      identityChecked:fields.has('identityChecked'),checkedBy:value('checkedBy'),reason:value('reason')})
    if(!window.confirm([student.name,student.studentPhone,'보호자 '+(student.guardianPhone||'없음'),
      '재신청에 사용할 정보만 정정할까요? 추가 청구나 수강 등록은 진행되지 않습니다.'].join('\n')))return
    if(request.current?.body!==body)request.current={body,key:crypto.randomUUID()}
    setBusy(true)
    setMessage('')
    try{
      const response=await fetch(endpoint,{method:'PATCH',cache:'no-store',redirect:'error',
        headers:{'Content-Type':'application/json','Idempotency-Key':request.current.key},
        signal:AbortSignal.timeout(15000),body})
      const result=await response.json()
      if(!response.ok||!result?.ok)return setMessage(result?.error||'이전 신청을 다시 확인해 주세요.')
      setCurrent(null)
      setMessage('정정 완료. 기존 청구 내역은 유지됩니다. 정정한 정보로 다시 신청해 주세요.')
      onRefresh()
    }catch{setMessage('저장 여부를 확인하지 못했습니다. 정정 화면을 다시 열어 확인해 주세요.')}
    finally{setBusy(false)}
  }

  return <div className="correction">
    {!current ? <button type="button" disabled={busy} onClick={load}>재신청 정보 정정</button> :
      <form autoComplete="off" onSubmit={submit}>
        <p>이름과 학생 번호 중 잘못 입력한 항목을 정정합니다. 최초 신청서와 청구서는 그대로 남습니다.</p>
        <label>학생 이름<input name="name" required maxLength={80} defaultValue={current.student.name}/></label>
        <label>학생 번호<input name="studentPhone" type="tel" required defaultValue={displayPhone(current.student.studentPhone)}/></label>
        <label>보호자 번호 (선택)<input name="guardianPhone" type="tel" defaultValue={displayPhone(current.student.guardianPhone??'')}/></label>
        <label>확인 담당자<input name="checkedBy" required maxLength={40}/></label>
        <label>정정 사유<input name="reason" required maxLength={200}/></label>
        <label><input type="checkbox" name="identityChecked" required/> 학생 본인과 기존 미납 종결 내역을 대조했습니다.</label>
        <button disabled={busy} type="submit">정정 내용 확인</button>
        <button disabled={busy} type="button" onClick={()=>{setCurrent(null);setMessage('')}}>닫기</button>
      </form>}
    {message && <p role="status">{message}</p>}
    <style jsx>{`
      .correction {grid-column:1/-1}
      form {display:grid;gap:10px;margin:12px 0;max-width:460px}
      input:not([type=checkbox]) {display:block;width:100%;border:1px solid #56627a;border-radius:6px;padding:8px;background:#171e2e;color:inherit}
      button {padding:6px 10px;border:1px solid #607a9a;border-radius:6px;color:#a8d2ff}
      p {margin:8px 0;line-height:1.6}
    `}</style>
  </div>
}

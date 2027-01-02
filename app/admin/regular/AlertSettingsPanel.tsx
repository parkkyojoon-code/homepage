'use client'

import { useRouter } from 'next/navigation'
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { ChevronDown } from 'lucide-react'
import type { AlertSettings } from '@/lib/regular/alert-settings'
import { watchVisibleStatus } from '@/lib/regular/visible-status'
import { displayPhone } from './registration-form'

const endpoint = '/api/admin/regular/alerts'
type Draft = Pick<AlertSettings, 'version' | 'registrationPhone' | 'errorPhone'>
const fields = [
  { key:'registrationPhone', title:'신규 등록 완료', hint:'홈페이지 첫 결제가 확인되면 학생 이름, 캠퍼스와 학생·보호자 번호를 보냅니다.' },
  { key:'errorPhone', title:'자동 처리 오류', hint:'등록 처리가 중단되면 학생과 확인이 필요한 단계를 알려 드립니다.' },
] as const

function status(number:string, ready:boolean, verified:boolean, worker:AlertSettings['workerStatus']) {
  if (!number) return '꺼짐'
  if (worker==='stale') return '연결 확인 필요'
  if (worker==='waiting') return '연결 대기'
  if (!verified) return '번호 인증 필요'
  return ready ? '켜짐' : '템플릿 대기'
}

function VerifyRecipient({kind,title,saved,refresh}:{
  kind:'registration'|'error';title:string;saved:AlertSettings;refresh:()=>Promise<void>
}){
  const [code,setCode]=useState('')
  const [busy,setBusy]=useState(false)
  const [message,setMessage]=useState('')
  const [error,setError]=useState('')
  const available=saved.verificationReady && saved.workerStatus==='active'
  async function submit(check:boolean){
    if(busy)return
    setBusy(true)
    setError('')
    setMessage('')
    try{
      const res=await fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json'},
        cache:'no-store',redirect:'error',signal:AbortSignal.timeout(15000),
        body:JSON.stringify({kind,version:saved.version,...(check&&{code})})})
      const data=await res.json()
      if(!res.ok||!data.ok){
        setError(data.error||'인증 상태를 확인해 주세요.')
        return
      }
      setCode('')
      if(check)await refresh()
      else setMessage('인증번호를 요청했습니다. 알림톡에 있는 6자리를 5분 안에 입력해 주세요.')
    }catch{setError('요청 결과를 확인하지 못했습니다. 화면을 새로고침해 주세요.')}
    finally{setBusy(false)}
  }
  return <div className="verify">
    <p>번호 인증 전에는 학생 정보가 전송되지 않습니다.</p>
    {!available && <p>인증용 알림톡 승인 및 서버 연결 대기 중</p>}
    <button type="button" disabled={busy||!available} aria-label={title+' 인증번호 받기'}
      onClick={()=>void submit(false)}>인증번호 받기</button>
    <div>
      <input type="text" inputMode="numeric" autoComplete="one-time-code" placeholder="인증번호 6자리"
        aria-label={title+' 인증번호'} value={code} maxLength={6} disabled={busy}
        onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();if(code.length===6)void submit(true)}}}
        onChange={e=>setCode(e.target.value.replace(/\D/g,''))}/>
      <button type="button" aria-label={title+' 번호 확인'} disabled={busy||code.length!==6}
        onClick={()=>void submit(true)}>번호 확인</button>
    </div>
    {message&&<p role="status">{message}</p>}
    {error&&<p role="alert">{error}</p>}
    <style jsx>{`
      .verify{margin-top:10px;color:#ffe2a4;font-size:14px}
      .verify div{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px}
      input,button{border:1px solid #ffffff40;background:#101d30;color:white;padding:9px 10px;border-radius:9px}
      input{width:145px;max-width:100%}button{cursor:pointer}button:disabled{opacity:.55;cursor:default}
      p{margin:6px 0}p[role=alert]{color:#ffc1be}
    `}</style>
  </div>
}

export default function AlertSettingsPanel() {
  const router = useRouter()
  const [open, setOpen] = useState(false)
  const [saved, setSaved] = useState<AlertSettings>()
  const [draft, setDraft] = useState<Draft>()
  const [saving, setSaving] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [saveError, setSaveError] = useState('')
  const [notice, setNotice] = useState('')
  const active = useRef<AbortController | null>(null)
  const stale = draft && draft.version !== saved?.version

  const sync = useCallback(async (payload?: Draft) => {
    if (!payload && active.current) return
    active.current?.abort()
    const controller = new AbortController()
    active.current = controller
    if (payload) setSaving(true)
    const timer = window.setTimeout(() => controller.abort(), 15000)
    try {
      const res = await fetch(endpoint, {
        cache:'no-store', signal:controller.signal, redirect:'error',
        ...(payload && { method:'PUT', headers:{'Content-Type':'application/json'}, body:JSON.stringify(payload) }),
      })
      if (res.status===401) return router.replace('/admin')
      const data = await res.json()
      controller.signal.throwIfAborted()
      if (payload && [400,409].includes(res.status) && data?.error) {
        setSaveError(data.error)
        if (res.status===409) setLoadError('다른 화면에서 설정을 변경했습니다.')
        return
      }
      if (!res.ok || !data?.version || fields.some(f => typeof data[f.key]!=='string')) throw Error()
      setSaved(data)
      setLoadError('')
      if (payload) {
        setDraft(undefined)
        setNotice('운영 알림 설정을 저장했습니다.')
      }
    } catch {
      if (active.current===controller) setLoadError(payload
        ? '저장 결과를 확인하지 못했습니다. 다시 불러와 저장된 번호를 확인해 주세요.'
        : '운영 알림 상태를 확인할 수 없습니다. 잠시 후 다시 시도해 주세요.')
    } finally {
      window.clearTimeout(timer)
      if (active.current===controller) {
        active.current = null
        setSaving(false)
      }
    }
  }, [router])

  useEffect(() => {
    if (window.location.hash==='#alerts') setOpen(true)
    void sync()
    const stop = watchVisibleStatus(() => { void sync() }, {intervalMs:60000})
    return () => {
      stop()
      active.current?.abort()
      active.current = null
    }
  }, [sync])

  function edit(key: keyof Omit<Draft,'version'>, value:string) {
    if (!saved) return
    setSaveError('')
    setNotice('')
    setDraft(previous => ({
      version:saved.version, registrationPhone:displayPhone(saved.registrationPhone),
      errorPhone:displayPhone(saved.errorPhone), ...previous, [key]:value,
    }))
  }

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (!draft || saving || stale || loadError) return
    setSaveError('')
    void sync(draft)
  }

  const enabled = saved && (saved.registrationPhone || saved.errorPhone)
  return <section id="alerts" aria-label="정규반 운영 알림">
    <h2><button type="button" aria-expanded={open} aria-controls="alert-settings"
      onClick={() => setOpen(!open)}>
      운영 알림톡
      <span className="summary">{!loadError && saved && <>
        <span>등록 {status(saved.registrationPhone,saved.registrationReady,saved.registrationVerified,saved.workerStatus)}</span>
        <span>오류 {status(saved.errorPhone,saved.errorReady,saved.errorVerified,saved.workerStatus)}</span>
      </>}</span>
      <ChevronDown size={18} aria-hidden />
    </button></h2>
    {loadError && <p role="alert">{loadError} <button type="button" onClick={() => void sync()}>다시 불러오기</button></p>}
    {!loadError && !saved && <p role="status">알림 설정을 확인하고 있습니다.</p>}
    {!loadError && saved && saved.reviewCount>0 && <p role="alert">
      운영 알림톡 {saved.reviewCount}건의 발송 결과를 솔라피에서 확인해 주세요.
    </p>}
    {!loadError && enabled && saved.workerStatus!=='active' && <p role="alert">
      {saved.workerStatus==='stale' ? '3분 넘게 알림 서버의 응답이 없습니다.' : '알림 서버 연결을 기다리고 있습니다.'} 등록 상황을 직접 확인해 주세요.
    </p>}
    <div hidden={!open} id="alert-settings">
      {saved && <form autoComplete="off" onSubmit={submit}>
        <p>모든 프로세스1 정규반에 적용됩니다. 번호를 비우고 저장하면 해당 알림만 꺼집니다. 일반 문자로 대체 발송하지 않습니다.</p>
        <p>두 번호를 먼저 저장한 뒤 각각 인증해 주세요. 다시 저장하면 아직 입력하지 않은 인증번호는 만료됩니다.</p>
        <div className="fields">
          {fields.map(({key,title,hint}) => <div key={key}>
            <label>{title} · 알림 받을 번호
              <input type="tel" autoComplete="off" placeholder="010-0000-0000" maxLength={15}
                value={draft?.[key] ?? displayPhone(saved[key])} disabled={saving}
                aria-describedby={key + '-hint'} onChange={event => edit(key,event.target.value)} />
            </label>
            <p id={key + '-hint'}>{hint}</p>
            {!draft && !loadError && saved[key] && (
              (key==='registrationPhone'?saved.registrationVerified:saved.errorVerified)
                ? <p>수신 번호 인증 완료</p>
                : <VerifyRecipient key={saved.version} kind={key==='registrationPhone'?'registration':'error'}
                    title={title} saved={saved} refresh={sync} />
            )}
          </div>)}
        </div>
        {(!saved.registrationReady || !saved.errorReady) && <p className="pending">
          번호 저장 후 각 항목의 수신 번호를 인증해 주세요. 인증 시점 이후 건부터 템플릿 승인 후 발송됩니다.
        </p>}
        {stale ? <p role="alert">다른 화면에서 설정을 변경했습니다. 저장된 번호를 불러온 뒤 다시 수정해 주세요.</p>
          : saveError && <p role="alert">{saveError}</p>}
        {notice && <p role="status">{notice}</p>}
        <div className="actions">
          {draft && <button type="button" disabled={saving} onClick={() => {
            setDraft(undefined)
            setSaveError('')
          }}>{stale ? '최신 설정으로 되돌리기' : '수정 취소'}</button>}
          <button type="submit" disabled={!draft || !!stale || !!loadError || saving}>{saving ? '저장 중…' : '알림 설정 저장'}</button>
        </div>
      </form>}
    </div>
    <style jsx>{`
      section { margin-top:24px; border:1px solid #ffffff1f; background:#ffffff0a; border-radius:18px; padding:16px 26px; scroll-margin-top:16px; }
      h2 { font-size:20px; font-weight:750; letter-spacing:-.02em; }
      button { cursor:pointer; padding:10px 16px; border:1px solid #ffffff30; background:#0b111c; border-radius:10px; color:#fff; font-weight:650; }
      h2 button { display:grid; align-items:center; gap:8px; grid-template-columns:auto 1fr auto; width:100%; padding:4px 0; background:none; border:0; }
      button:hover { border-color:#80acff; }
      [aria-expanded=true] :global(svg) { transform:rotate(180deg); }
      .summary, .actions { display:flex; flex-wrap:wrap; align-items:center; justify-content:flex-end; gap:6px 14px; }
      .summary { font-size:14px; font-weight:500; color:#c8d4e5; }
      p { font-size:14px; color:#aab5c8; margin-top:8px; }
      [role=alert] { color:#ffa7a0; }
      [role=status] { color:#72e9ac; }
      .pending { color:#ffcf85; }
      p button { padding:6px 10px; }
      .fields { display:grid; gap:16px; grid-template-columns:repeat(2,minmax(0,1fr)); margin-block:18px; }
      label { display:grid; gap:8px; font-size:14px; font-weight:600; }
      input { border:1px solid #ffffff30; border-radius:10px; background:#0b111c; color:#fff; padding:11px 12px; min-width:0; width:100%; font-size:16px; font-weight:400; }
      button:focus-visible, input:focus-visible { outline:2px solid #76abff; outline-offset:2px; }
      .actions { margin:14px 0 4px; }
      [type=submit] { background:#0967e8; }
      button:disabled { opacity:.5; cursor:default; }
      @media(max-width:640px) {
        section { padding-inline:16px; }
        .fields { grid-template-columns:1fr; }
        h2 button { grid-template-columns:1fr auto; text-align:left; }
        .summary { grid-row:2; grid-column:1/-1; justify-content:flex-start; }
      }
    `}</style>
  </section>
}

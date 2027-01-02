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
  { key:'registrationPhone', title:'실장님 · 신규 등록 완료', hint:'홈페이지 첫 결제가 확인되면 학생 이름, 캠퍼스와 학생·보호자 번호를 보냅니다.' },
  { key:'errorPhone', title:'원장님 · 자동 처리 오류', hint:'등록 처리가 중단되면 학생과 확인이 필요한 단계를 알려 드립니다.' },
] as const

function status(number:string, ready:boolean, worker:AlertSettings['workerStatus']) {
  if (!number) return '꺼짐'
  if (worker==='stale') return '연결 확인 필요'
  if (worker==='waiting') return '연결 대기'
  return ready ? '켜짐' : '템플릿 대기'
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
        <span>등록 {status(saved.registrationPhone,saved.registrationReady,saved.workerStatus)}</span>
        <span>오류 {status(saved.errorPhone,saved.errorReady,saved.workerStatus)}</span>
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
        <div className="fields">
          {fields.map(({key,title,hint}) => <div key={key}>
            <label>{title} 수신 번호
              <input type="tel" autoComplete="off" placeholder="010-0000-0000" maxLength={15}
                value={draft?.[key] ?? displayPhone(saved[key])} disabled={saving}
                aria-describedby={key + '-hint'} onChange={event => edit(key,event.target.value)} />
            </label>
            <p id={key + '-hint'}>{hint}</p>
          </div>)}
        </div>
        {(!saved.registrationReady || !saved.errorReady) && <p className="pending">
          템플릿 승인과 연결이 끝나기 전에도 번호를 저장할 수 있습니다. 준비된 알림만 발송됩니다.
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

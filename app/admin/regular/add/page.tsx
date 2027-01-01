'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { ArrowLeft, CheckCircle2 } from 'lucide-react'
import AccessChoice from '../AccessChoice'
import RegistrationFields from '../RegistrationFields'
import { displayPhone, emptyFields } from '../registration-form'
import { accessScope, campusOptions, quickRequest, type Campus } from '../quick-registration'

type Review = Exclude<ReturnType<typeof quickRequest>, string> & { key: string }
type Saved = { studentKey: string; studentName: string; classLabel: string; duplicate: boolean; manual: boolean }
const endpoint = '/api/admin/regular'

export default function AddRegularStudent() {
  const router = useRouter()
  const [choices, setChoices] = useState<Campus[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [draft, setDraft] = useState(emptyFields)
  const [group, setGroup] = useState('')
  const [selected, setSelected] = useState('')
  const [manual, setManual] = useState(false)
  const [review, setReview] = useState<Review | null>(null)
  const [saved, setSaved] = useState<Saved | null>(null)
  const [error, setError] = useState('')
  const [reloadClasses, setReloadClasses] = useState(false)
  const [saving, setSaving] = useState(false)
  const [uncertain, setUncertain] = useState(false)
  const submitting = useRef(false)
  const campus = choices.find(c => c.courses[0]?.classId === group)
  const heading = useRef<HTMLHeadingElement>(null)

  useEffect(() => {
    const controller = new AbortController()
    const timer = window.setTimeout(() => controller.abort(), 20000)
    let active = true
    async function load() {
      try {
        const res = await fetch(endpoint + '?view=classes', {
          cache: 'no-store', redirect: 'error', signal: controller.signal,
        })
        if (!active) return
        if (res.status === 401) return router.replace('/admin')
        if (res.status === 404) return setLoadError('정규반 등록 기능이 아직 열리지 않았습니다.')
        if (!res.ok) throw new Error()
        const data = await res.json()
        if (active) setChoices(campusOptions(data))
      } catch {
        if (active) setLoadError('등록 가능한 수업을 불러오지 못했습니다. 잠시 후 다시 확인해 주세요.')
      } finally {
        window.clearTimeout(timer)
        if (active) setLoading(false)
      }
    }
    void load()
    return () => { active = false; controller.abort(); window.clearTimeout(timer) }
  }, [attempt, router])

  function reload() {
    setGroup('')
    setSelected('')
    setChoices([])
    setLoading(true)
    setLoadError('')
    setAttempt(n => n + 1)
  }

  function prepare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const result = quickRequest(draft, campus, selected, manual)
    if (typeof result === 'string') return setError(result)
    setReview({ ...result, key: crypto.randomUUID() })
    setError('')
    heading.current?.focus()
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!review || submitting.current) return
    submitting.current = true
    setSaving(true)
    setError('')
    try {
      const res = await fetch(endpoint, {
        method: 'POST', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(30000),
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': review.key },
        body: JSON.stringify(review.payload),
      })
      if (res.status === 401) return router.replace('/admin')
      if (res.status >= 500 || res.status === 408) throw new Error()
      const data = await res.json()
      if (!res.ok) {
        setError(data?.error || '등록할 학생 정보와 반을 다시 확인해 주세요.')
        setReloadClasses(res.status === 409)
        setUncertain(false)
        return
      }
      const row = data?.registration
      if (!row?.id || !row.studentKey || row.source !== 'onsite' || !row.paid || typeof data.duplicate !== 'boolean')
        throw new Error()
      setSaved({ studentName: row.studentName, studentKey: row.studentKey, classLabel: row.classLabel,
        manual: !!row.lms?.manualAccess || row.lms?.status === 'manual', duplicate: data.duplicate })
      setReview(null)
      setDraft(emptyFields)
      setUncertain(false)
      setManual(false)
      heading.current?.focus()
    } catch {
      // Keep the reviewed body and idempotency key until the server acknowledges this request.
      setUncertain(true)
      setError('저장 결과를 확인하지 못했습니다. 새로 등록하지 말고 같은 요청으로 결과를 확인해 주세요.')
    } finally {
      submitting.current = false
      setSaving(false)
    }
  }

  return <main>
    <nav>
      <Link href="/admin/dashboard"><ArrowLeft size={16} aria-hidden /> 대시보드</Link>
      <Link href="/admin/regular">정규반 등록 내역</Link>
    </nav>
    <h1 tabIndex={-1} ref={heading}>{saved ? '등록 결과' : review ? '등록 내용 확인' : '정규반 학생 추가'}</h1>
    {!saved && <p>외부에서 수납이 끝난 학생을 등록합니다. 결제선생 청구서는 보내지 않습니다.</p>}
    {saved ? <section role="status">
      <h2><CheckCircle2 size={21} aria-hidden />{saved.duplicate ? '이미 등록한 내역입니다.' : '학생 등록을 저장했습니다.'}</h2>
      <strong>{saved.studentName} · {saved.studentKey} · {saved.classLabel}</strong>
      {saved.manual && <p className="warning">대치온 차시와 공통 자료실 권한은 담당자가 직접 확인해 주세요.</p>}
      <p>대치온과 알림톡, 명단 반영 결과는 등록 내역에서 확인해 주세요.</p>
      <div className="actions">
        <Link href="/admin/regular">등록 내역 보기</Link>
        <button className="primary" type="button" onClick={() => {
          setSaved(null); reload(); heading.current?.focus()
        }}>다음 학생 추가</button>
      </div>
    </section> : review ? <section>
      <form key="confirmation" onSubmit={save} autoComplete="off">
        <dl>
          <dt>수강 반</dt><dd>{review.course}</dd>
          <dt>학생 이름</dt><dd>{review.payload.student.name}</dd>
          <dt>학생 본인 번호</dt><dd>{displayPhone(review.payload.student.studentPhone)}</dd>
          <dt>보호자 번호</dt><dd>{displayPhone(review.payload.student.guardianPhone || '') || '미입력'}</dd>
          <dt>알림톡 수신 번호</dt><dd>{displayPhone(review.payload.noticePhone)}</dd>
        </dl>
        <div className="summary">
          <strong>{review.payload.manualAccess ? '대치온 차시 권한 수동 설정' : '대치온 자동 등록'}</strong>
          <p className={review.payload.manualAccess ? 'warning' : ''}>{accessScope(review.online, !!review.payload.manualAccess)}</p>
          <p>자동 연동이 켜져 있으면 등록 후 안내 알림톡을 보냅니다. 학생 본인이 디스코드 계정을 연결하고 서버에 입장하면 개인관리방을 준비합니다.</p>
        </div>
        <label className="ack"><input type="checkbox" required disabled={saving || uncertain} />
          외부 수납 완료와 수강 반, 안내를 받을 번호를 확인했습니다.</label>
        {error && <p role="alert">{error}</p>}
        <div className="actions">
          <button type="button" disabled={saving || uncertain} onClick={() => {
            if (reloadClasses) { reload(); setReloadClasses(false) }
            setReview(null); setError(''); heading.current?.focus()
          }}>{reloadClasses ? '반 다시 선택' : '수정'}</button>
          <button className="primary" type="submit" disabled={saving || reloadClasses}>
            {saving ? '등록 중…' : uncertain ? '같은 요청으로 결과 확인' : '학생 등록'}
          </button>
        </div>
      </form>
    </section> : loading ? <p role="status">수업을 불러오는 중입니다.</p> : loadError || !choices.length ? <section>
      <p role="alert">{loadError || '등록할 수 있는 수업이 없습니다. 오페론 상품 설정과 반을 확인해 주세요.'}</p>
      <div className="actions"><Link href="/admin/regular/operon">오페론 상품 설정</Link>
        <button type="button" onClick={reload}>다시 불러오기</button>
      </div>
    </section> : <section>
      <form key="new" onSubmit={prepare} autoComplete="off">
        <RegistrationFields draft={draft} direct={false} quick update={patch => setDraft({ ...draft, ...patch })} />
        <div className="rows">
          <label>수강 캠퍼스
            <select required value={group} onChange={e => { setGroup(e.target.value); setSelected('') }}>
              <option value="">온라인 또는 캠퍼스 선택</option>
              {choices.map(c => <option key={c.courses[0].classId} value={c.courses[0].classId}>{c.name}</option>)}
            </select>
          </label>
          {campus && campus.courses.length > 1 && <label>수강 반
            <select required value={selected} onChange={e => setSelected(e.target.value)}>
              <option value="">수강 반 선택</option>
              {campus.courses.map(c => <option key={c.classId} value={c.classId}>{c.label}</option>)}
            </select>
          </label>}
          {campus && !campus.online && campus.courses.length === 1 && <p>수강 반 · {campus.courses[0].label}</p>}
        </div>
        {campus && <AccessChoice online={campus.online} manual={manual} change={setManual} />}
        {error && <p role="alert">{error}</p>}
        <button className="primary" type="submit">등록 내용 확인</button>
      </form>
    </section>}
    <style jsx>{`
      main { max-width: 760px; margin: auto; padding: 34px 20px 80px; font-size: 15px; color-scheme: dark; word-break: keep-all; overflow-wrap: anywhere; }
      nav, nav :global(a), .actions, h2 { display: flex; align-items: center; gap: 8px; }
      nav, .actions { justify-content: space-between; flex-wrap: wrap; }
      nav { margin-bottom: 28px; }
      main :global(a) { color: #9cbfff; font-size: 14px; text-decoration: none; }
      h1 { font-size: 28px; font-weight: 800; letter-spacing: -.03em; outline: none; }
      h2 { font-size: 20px; color: #72e9ac; margin-bottom: 12px; }
      p, dt { color: #bac5d8; font-size: 14px; }
      p { margin-top: 6px; }
      section { margin-top: 22px; padding: 26px; border: 1px solid #ffffff1f; border-radius: 18px; background: #ffffff0a; }
      form, dl, label { display: grid; }
      form { gap: 20px; }
      .rows { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%,240px),1fr)); align-items: end; gap: 12px; }
      .rows p { align-self: center; }
      label { font-weight: 600; font-size: 14px; gap: 7px; min-width: 0; }
      select, button { font: inherit; border: 1px solid #ffffff30; border-radius: 10px; background: #0b111c; color: white; padding: 11px 12px; }
      select { font-size: 16px; font-weight: 400; width: 100%; min-width: 0; }
      :is(select,input,button):focus-visible { outline: 2px solid #76abff; outline-offset: 2px; }
      dl { grid-template-columns: auto 1fr; gap: 12px 24px; }
      .summary { background: #16356960; padding: 14px; border-radius: 10px; }
      .warning, [role=alert] { color: #ffcf85; }
      .ack { display: flex; align-items: flex-start; gap: 10px; cursor: pointer; }
      input { flex: none; width: 17px; height: 17px; margin-top: 3px; accent-color: #4d8bf5; }
      .actions { gap: 16px; }
      section > .actions { margin-top: 20px; }
      button { font-weight: 650; cursor: pointer; }
      button:disabled { opacity: .55; cursor: default; }
      .primary { flex: 1; padding: 13px 18px; background: linear-gradient(135deg, #005aea, #3676df); border-color: transparent; }
      @media(max-width: 640px) { main { padding: 22px 14px 50px; } section { padding: 19px 16px; } dl { gap: 10px 14px; } }
    `}</style>
  </main>
}

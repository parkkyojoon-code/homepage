import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useRouter } from 'next/navigation'
import RegistrationFields from './RegistrationFields'
import { editRequest, emptyFields, fieldsForEdit, type RecordDetail } from './registration-form'

type Review = Exclude<ReturnType<typeof editRequest>, string> & { key: string }
type Target = Pick<RecordDetail, 'id' | 'source'> & { studentKey: string; classLabel: string }
const endpoint = '/api/admin/regular'

export default function EditRegistration({ row, dismiss }: {
  row: Target
  dismiss: (saved?: boolean) => void
}) {
  const router = useRouter()
  const dialog = useRef<HTMLDialogElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const [attempt, setAttempt] = useState(0)
  const [record, setRecord] = useState<RecordDetail | null>(null)
  const [draft, setDraft] = useState(emptyFields)
  const [reason, setReason] = useState('')
  const [review, setReview] = useState<Review | null>(null)
  const [error, setError] = useState('')
  const [mode, setMode] = useState<'loading' | 'editing' | 'saving' | 'uncertain' | 'conflict' | 'failed'>('loading')
  const request = useRef<AbortController | null>(null)
  const saving = mode === 'saving'
  const uncertain = mode === 'uncertain'

  useEffect(() => {
    const modal = dialog.current!
    if (!modal.open) modal.showModal()
    const close = () => modal.close()
    window.addEventListener('pagehide', close)
    return () => {
      request.current?.abort()
      window.removeEventListener('pagehide', close)
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    const timer = window.setTimeout(() => controller.abort(), 20000)
    let active = true
    async function load() {
      try {
        const response = await fetch(endpoint + '?id=' + encodeURIComponent(row.id), {
          cache: 'no-store', redirect: 'error', signal: controller.signal,
        })
        if (!active) return
        if (response.status === 401) return router.replace('/admin')
        if (!response.ok) throw new Error()
        const detail: RecordDetail = await response.json()
        if (!active) return
        if (detail.id !== row.id || detail.source !== row.source || !Number.isInteger(detail.version) ||
            !detail.student?.studentPhone || !detail.noticePhone || (detail.source === 'onsite' && !detail.evidence))
          throw new Error()
        setDraft(fieldsForEdit(detail))
        setRecord(detail)
        setMode('editing')
      } catch {
        if (active) {
          setError('최신 등록 정보를 불러오지 못했습니다. 목록과 로그인 상태를 확인해 주세요.')
          setMode('failed')
        }
      } finally { window.clearTimeout(timer) }
    }
    void load()
    return () => { active = false; controller.abort(); window.clearTimeout(timer) }
  }, [attempt, router, row.id, row.source])

  function reload() {
    setRecord(null)
    setMode('loading')
    setDraft(emptyFields)
    setReason('')
    setReview(null)
    setError('')
    setAttempt(n => n + 1)
  }

  function prepare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!record || mode !== 'editing') return
    const result = editRequest(record, draft, reason)
    if (typeof result === 'string') return setError(result)
    setReview({ ...result, key: crypto.randomUUID() })
    setError('')
    heading.current?.focus()
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!review || request.current || !(mode === 'editing' || uncertain)) return
    const controller = new AbortController()
    request.current = controller
    setMode('saving')
    setError('')
    const timer = window.setTimeout(() => controller.abort(), 30000)
    try {
      const res = await fetch(endpoint, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': review.key },
        cache: 'no-store', redirect: 'error', signal: controller.signal, body: JSON.stringify(review.payload),
      })
      if (res.status === 401) return router.replace('/admin')
      if (res.status >= 500 || res.status === 408) throw new Error()
      const data = await res.json()
      if (!res.ok) {
        setError(data?.error || '저장할 수 없습니다. 등록 정보를 다시 확인해 주세요.')
        setMode(res.status === 409 ? 'conflict' : 'editing')
        return
      }
      if (data?.ok !== true || typeof data.duplicate !== 'boolean') throw new Error()
      dismiss(true)
    } catch {
      setMode('uncertain')
      setError('저장 여부를 확인하지 못했습니다. 같은 요청으로 결과를 확인하거나 창을 닫고 최신 정보를 확인해 주세요.')
    } finally {
      window.clearTimeout(timer)
      request.current = null
    }
  }

  return <dialog ref={dialog} aria-labelledby="edit-title" onClose={() => dismiss()}
    onCancel={event => { if (saving) event.preventDefault() }}>
    <h2 id="edit-title" tabIndex={-1} ref={heading}>{review ? '변경 사항 확인' : '등록 정보 수정'}</h2>
    <p>{row.studentKey} · {row.classLabel}</p>
    {mode === 'loading' ? <p role="status">최신 등록 정보를 불러오는 중입니다.</p> :
      mode === 'failed' ? <>
        <p role="alert">{error}</p>
        <div className="actions">
          <button type="button" onClick={() => dismiss()}>닫기</button>
          <button type="button" onClick={reload}>다시 불러오기</button>
        </div>
      </> : record && (review ? (
        <form key="review" onSubmit={save}>
          <strong>{record.student.name} · {record.source === 'onsite' ? '관리자 직접 등록' : '홈페이지 결제'}</strong>
          <dl>{review.rows.map(([label, before, after]) => <div key={label}>
            <dt>{label}</dt><dd><del>{before || '미입력'}</del> → <strong>{after || '미입력'}</strong></dd>
          </div>)}</dl>
          <p>확인 담당자 · {review.payload.checkedBy}<br />수정 사유 · {review.payload.reason}</p>
          <p>이름·연락처와 직접 등록 건의 수납 상태는 Google Sheets에 반영됩니다. 기존 대치온·디스코드 계정은 자동으로 수정되지 않으며 알림톡도 다시 발송되지 않습니다.</p>
          <p className="warning">학생 정보나 수신 번호를 수정하면 사용 전인 디스코드 전용 링크가 만료됩니다. 기존 계정의 연결 상태와 새 수신자를 직접 확인하고, 아직 연결하지 않은 학생에게는 링크를 재발급해 주세요.</p>
          {error && <p role="alert">{error}</p>}
          {mode === 'conflict' ? <>
            <p>자동으로 덮어쓰지 않았습니다. 수정안을 지우고 최신 등록 정보를 다시 불러와 대조해 주세요.</p>
            <div className="actions">
              <button type="button" onClick={() => dismiss()}>닫기</button>
              <button className="primary" type="button" onClick={reload}>최신 정보 불러오기</button>
            </div>
          </> : <>
            <label className="check"><input type="checkbox" required disabled={saving || uncertain} />
              학생 본인과 알림톡 수신 번호를 대조하고 위 변경 사항을 확인했습니다.</label>
            <div className="actions">
              <button type="button" disabled={saving} onClick={() => dismiss()}>닫기</button>
              {!uncertain && <button type="button" disabled={saving} onClick={() => {
                setReview(null); setError(''); heading.current?.focus()
              }}>다시 수정</button>}
              <button type="submit" className="primary" disabled={saving}>
                {saving ? '저장 중…' : uncertain ? '같은 요청으로 결과 확인' : '수정 저장'}
              </button>
            </div>
          </>}
        </form>
      ) : (
        <form key="draft" autoComplete="off" onSubmit={prepare}>
          {record.source === 'web' ? <p>홈페이지 결제 금액, 청구 번호와 수납 내역은 이곳에서 수정할 수 없습니다.</p> :
            record.checkedBy && <p>이전 확인 담당자 · {record.checkedBy}</p>}
          <RegistrationFields draft={draft} direct={record.source === 'onsite'} allowExternal={record.evidence?.kind === 'external'}
            update={patch => setDraft({ ...draft, ...patch })} />
          <label>수정 사유
            <textarea rows={2} required maxLength={200} value={reason} placeholder="변경 이유를 200자 이내로 입력해 주세요" onChange={e => setReason(e.target.value)} />
          </label>
          {error && <p role="alert">{error}</p>}
          <div className="actions">
            <button type="button" onClick={() => dismiss()}>취소</button>
            <button type="submit" className="primary">변경 사항 확인</button>
          </div>
        </form>
      ))}
    <style jsx>{`
      dialog { width: min(700px, calc(100% - 24px)); max-height: 90dvh; overflow-y: auto; overscroll-behavior: contain; margin: auto; padding: clamp(16px,4vw,26px); color: white; color-scheme: dark; background: #141b27; border: 1px solid #ffffff30; border-radius: 18px; word-break: keep-all; overflow-wrap: anywhere; }
      dialog::backdrop { background: #000b; }
      h2 { font-size: 20px; font-weight: 750; margin-bottom: 5px; }
      p, dt, del { font-size: 14px; color: #c2cde0; }
      form { display: grid; gap: 18px; margin-top: 16px; }
      form, dl, label, div { min-width: 0; }
      dl div { padding: 10px 0; border-top: 1px solid #ffffff26; }
      .warning, [role=alert] { color: #ffcf85; }
      label { display: grid; font-size: 14px; font-weight: 600; gap: 7px; }
      .check, .actions { display: flex; gap: 10px; }
      .actions { flex-wrap: wrap; }
      input { flex: none; height: 17px; width: 17px; accent-color: #4d8bf5; margin-top: 3px; }
      button, textarea { font: inherit; color: white; background: #0b111c; border: 1px solid #ffffff30; padding: 11px 12px; border-radius: 10px; }
      textarea { width: 100%; min-width: 0; resize: vertical; font-size: 16px; font-weight: 400; }
      button { cursor: pointer; font-weight: 650; }
      button:disabled { opacity: .6; cursor: wait; }
      .primary { background: #165edc; flex: 1 1 140px; }
      :is(button, input, textarea):focus-visible { outline: 2px solid #76abff; outline-offset: 2px; }
    `}</style>
  </dialog>
}

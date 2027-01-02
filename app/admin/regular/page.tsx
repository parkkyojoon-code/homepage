'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { ArrowLeft, CheckCircle2, ChevronDown, RefreshCw } from 'lucide-react'
import type { DiscordView } from '@/lib/regular/discord-contract'
import { watchVisibleStatus } from '@/lib/regular/visible-status'

import RegistrationFields from './RegistrationFields'
import DeliveryIssues from './DeliveryIssues'
import BillClosure from './BillClosure'
import ClosedCorrection from './ClosedCorrection'
import LmsSafeguards from './LmsSafeguards'
import BillingRecovery from './BillingRecovery'
import AlertSettingsPanel from './AlertSettingsPanel'
import AccessChoice from './AccessChoice'
import { accessScope } from './quick-registration'
import EditRegistration from './EditRegistration'
import { displayPhone, emptyFields, postRegistration, readFields, type Student, type Evidence } from './registration-form'

interface ClassOption {
  classId: string
  label: string
}

const lmsStatus = { pending: '처리 대기', running: '처리 중', review: '확인 필요', done: '등록 완료', manual: '계정 확인 완료 · 권한 수동 설정' }
const tagStatus = { pending: '대기', running: '처리 중', review: '확인 필요', done: '적용 완료' }

interface LmsProgress {
  status: keyof typeof lmsStatus
  tagState?: keyof typeof tagStatus
  tagName?: string | null
  manualAccess?: boolean
  firstVideoVerified?: boolean
  issue: string | null
  completed: number
  total: number
  studentId: string | null
}

function lmsSummary(lms: LmsProgress) {
  if (lms.manualAccess && lms.status !== 'manual') return `대치온 계정 ${lmsStatus[lms.status]} · 권한 수동 설정`
  const progress = lms.total > 0 ? ` · ${lms.completed}/${lms.total}` : ''
  return `대치온 ${lmsStatus[lms.status]}${progress}`
}

const discordStatus = {
  waiting: '링크 발급 대기', issued: '본인 연결 대기', expired: '전용 링크 만료',
  checking: '가입 조회 대기', invite: '초대 수락 대기', invite_expired: '초대 만료', rules: '서버 규칙 동의 대기',
  invite_pending: '초대 발급 요청 중', invite_delayed: '초대 발급 지연',
  creating: '개인관리방 준비 중', ready: '개인관리방 연결 완료', review: '계정·개인방 확인 필요',
}

interface DiscordProgress {
  status: keyof typeof discordStatus
  issue: string | null
  userId: string | null
  roomId: string | null
  canIssue: boolean
}

const reissueLink = (discord: DiscordProgress) => !!discord.userId || discord.status !== 'waiting'

type StudentCard = NonNullable<DiscordView['card']>
const cardStatus: Record<StudentCard['status'], string> = {
  waiting: '조회 대기', missing: '미제출', review: '대조 필요', submitted: '제출 확인',
}
const shippingStatus: Record<StudentCard['shipping'], string> = {
  pickup: '현장 수령', pending: '배송지 확인 대기', incomplete: '배송지 보완 필요', provided: '배송지 입력됨 · 발송 별도 확인',
}
function textbookLabel(card: StudentCard) {
  if (card.shipping === 'pending' && card.status === 'review') return '배송지 사용 보류'
  if (card.shipping === 'pending' && card.status === 'missing') return '학생카드 작성 대기'
  return shippingStatus[card.shipping]
}
const welcomeStatus = {
  restored: '재발급으로 전체 안내 전송 완료',
  waiting: '발송 대기', sending: '발송 중', accepted: '발송 접수', review: '확인 필요', manual: '수동 전달 대상',
}

const reissueStatus = {
  queued: '발송 대기', sending: '발송 중', accepted: '발송 접수', review: '발송 확인 필요', cancelled: '발송 취소',
}
const koreaTime = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', dateStyle: 'short', timeStyle: 'short' })
const boardTime = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', timeStyle: 'medium', hour12: false })
const checkedTime = (value: string) => Number.isFinite(Date.parse(value)) ? koreaTime.format(new Date(value)) : '시각 미확인'

interface Registration {
  id: string
  studentKey: string
  studentName: string
  month: string
  classLabel: string
  source: 'web' | 'onsite'
  paid: boolean
  rosterState: 'pending' | 'synced' | 'review'
  rosterDelayed?: boolean
  lms?: LmsProgress
  discord?: DiscordProgress
  recovery?: { paused: boolean; beforeIssue?:boolean; canRecheck?: boolean; canResumeSetup?:boolean; status: keyof typeof reissueStatus | null; at: string | null }
  card?: StudentCard & { issue: string | null; checkedAt: string | null }
  welcome?: { status: keyof typeof welcomeStatus; recipientLast4?: string; issue: string | null; at: string | null }
}

const registrationFilters: Record<string, (row: Registration) => boolean> = {
  '전체': () => true,
  '확인 필요': row => row.rosterState === 'review' || !!row.rosterDelayed || row.lms?.status === 'review' || row.lms?.tagState === 'review' ||
    ['review', 'expired', 'invite_expired', 'invite_delayed'].includes(row.discord?.status ?? '') ||
    row.recovery?.status === 'review' || !!(row.recovery?.beforeIssue && row.recovery.paused) ||
    row.card?.status === 'review' || row.card?.shipping === 'incomplete' || !!row.card?.issue || row.welcome?.status === 'review',
  '학생카드 미제출': row => row.card?.status === 'missing',
  '카드 조회 대기': row => row.card?.status === 'waiting',
  '배송지 보완': row => row.card?.shipping === 'incomplete',
  '알림톡 발송 대기': row => row.welcome?.status === 'waiting',
  '전용 링크 수동 전달': row => row.welcome?.status === 'manual',
  '차시 권한 수동 설정': row => !!row.lms?.manualAccess || row.lms?.status === 'manual',
  '입장 대기': row => ['issued', 'invite', 'rules'].includes(row.discord?.status ?? ''),
}

const billStatus = {
  queued: '발송 대기', sending: '발송 중', uncertain: '결제선생 재확인 중',
  waiting: '결제 대기', review: '확인 필요', paid: '결제 완료', closed: '신청 종결',
}

interface FirstBill {
  closure?: 'available' | 'queued' | 'retry' | 'blocked'
  registrationId: string
  studentKey: string
  studentName: string
  classLabel: string
  total: number
  payerLast4: string
  billId: string | null
  status: keyof typeof billStatus
  delayed?: boolean
  issue: string | null
  paidOn: string | null
}

interface Board {
  onlineClass?: ClassOption | null
  extraOnline?: ClassOption[]
  classes: ClassOption[]
  registrations: Registration[]
  billing?: FirstBill[]
  discordUnavailable?: boolean
  followupUnavailable?: boolean
  recoveryUnavailable?: boolean
}

const onlineCourses = (board:Board) => [...(board.onlineClass?[board.onlineClass]:[]),...(board.extraOnline??[])]
const courses = (board: Board) => [...onlineCourses(board), ...board.classes]

interface Confirmation {
  key: string
  manualAccess: boolean
  checkedBy: string
  course: ClassOption
  student: Student
  noticePhone: string
  evidence: Evidence
}

const endpoint = '/api/admin/regular'
const disabledMessage = '정규반 등록 기능이 아직 열리지 않았습니다.'
const sheetStatus = { pending: '반영 대기', synced: '반영 완료', review: '확인 필요' }
const monthLabel = (month: string) => `${month.slice(0, 4)}년 ${Number(month.slice(5))}월`
const initial = { course: '', courseLabel: '', manualAccess: false, ...emptyFields }

// Keep the one-time URL out of the registration list and discard it when the dialog closes.
function DiscordLinkDialog({ row, dismiss }: { row: Registration; dismiss: () => void }) {
  const router = useRouter()
  const dialog = useRef<HTMLDialogElement>(null)
  const request = useRef<AbortController | null>(null)
  const [sending, setSending] = useState(false)
  const [issued, setIssued] = useState<{ url: string; expiresAt: string } | null>(null)
  const [error, setError] = useState('')
  const [copyMessage, setCopyMessage] = useState('')
  const reissue = !!row.discord && reissueLink(row.discord)

  useEffect(() => {
    const modal = dialog.current!
    if (!modal.open) modal.showModal()
    function hide() {
      request.current?.abort()
      setIssued(null)
      modal.close()
    }
    window.addEventListener('pagehide', hide)
    return () => {
      request.current?.abort()
      window.removeEventListener('pagehide', hide)
    }
  }, [])

  async function issue(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (request.current || issued || !row.discord?.canIssue) return
    const controller = new AbortController()
    request.current = controller
    setSending(true)
    const timer = window.setTimeout(() => controller.abort(), 20000)
    try {
      const res = await fetch(endpoint + '/discord', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        cache: 'no-store', redirect: 'error', signal: controller.signal,
        body: JSON.stringify({ registrationId: row.id, studentKey: row.studentKey, reissue }),
      })
      if (res.status === 401) return router.replace('/admin')
      const data = await res.json()
      if (!res.ok && data?.error) return setError(data.error)
      const url = new URL(data.url)
      if (!res.ok || url.origin !== window.location.origin || url.pathname !== '/regular/discord' ||
          url.search || !/^#link=[\w-]{43}$/.test(url.hash) || !Number.isFinite(Date.parse(data.expiresAt))) throw new Error()
      if (!controller.signal.aborted) setIssued({ url: url.href, expiresAt: data.expiresAt })
    } catch {
      setError('발급 결과를 확인하지 못했습니다. 다시 발급하기 전에 등록 내역을 확인해 주세요.')
    } finally {
      window.clearTimeout(timer)
      request.current = null
      setSending(false)
    }
  }

  async function copy() {
    if (!issued) return
    try {
      await navigator.clipboard.writeText(issued.url)
      setCopyMessage('링크를 복사했습니다.')
    } catch {
      setCopyMessage('위 링크를 직접 선택해 복사해 주세요.')
    }
  }

  return <dialog ref={dialog} aria-labelledby="link-title" onClose={dismiss}
    onCancel={event => { if (sending) event.preventDefault() }}>
    <h2 id="link-title">디스코드 전용 링크 {reissue ? '재발급' : '발급'}</h2>
    <strong>{row.studentName} · {row.studentKey}</strong>
    <p>{row.classLabel}</p>
    {issued ? <>
      <p>이 창을 닫으면 링크를 다시 볼 수 없습니다. 자동 발송되지 않으니 학생 본인 또는 신청 때 지정한 알림톡 수신자에게만 전달해 주세요.</p>
      <code tabIndex={0}>{issued.url}</code>
      <p>유효 기한 · {new Date(issued.expiresAt).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })} (한국 시간)</p>
      {copyMessage && <p role="status">{copyMessage}</p>}
      <div>
        <button type="button" onClick={() => dialog.current?.close()}>닫기</button>
        <button type="button" className="primary" onClick={copy}>링크 복사</button>
      </div>
    </> : error ? <>
      <p role="alert">{error}</p>
      <div><button type="button" onClick={() => dialog.current?.close()}>닫고 목록 새로고침</button></div>
    </> : <form onSubmit={issue} autoComplete="off">
      {reissue && <p className="warning">기존 링크와 진행 중인 로그인은 무효화됩니다. 기존에 연결된 디스코드 계정은 바뀌지 않습니다.</p>}
      {row.welcome && <p className="warning">수동 발급하면 첫 안내 알림톡의 자동 발송이 중단됩니다. 이미 접수된 알림톡은 취소되지 않으니 발송 내역을 먼저 확인해 주세요.</p>}
      <p>학생 전용 링크입니다. 수동으로 전달할 때는 학생 본인 또는 신청 시 지정한 알림톡 수신자를 확인해 주세요. 청구서 수신 번호와 다를 수 있습니다.</p>
      <label><input type="checkbox" required disabled={sending} />명단의 이름과 관리번호를 확인하고 링크를 받을 사람의 번호를 대조했습니다.</label>
      <div>
        <button type="button" disabled={sending} onClick={() => dialog.current?.close()}>취소</button>
        <button type="submit" className="primary" disabled={sending}>{sending ? '발급 중…' : reissue ? '새 링크 재발급' : '전용 링크 발급'}</button>
      </div>
    </form>}
    <style jsx>{`
      dialog { margin: auto; width: min(450px, calc(100% - 28px)); padding: 24px; color: white; background: #141b27; border: 1px solid #ffffff30; border-radius: 18px; }
      dialog::backdrop { background: #000b; }
      h2 { font-size: 20px; margin-bottom: 16px; }
      p { font-size: 14px; color: #c2cde0; margin: 6px 0 12px; }
      .warning, [role=alert] { color: #ffcf85; }
      code { display: block; padding: 12px; word-break: break-all; background: #0b111c; border-radius: 10px; font-size: 14px; user-select: all; }
      label, div { display: flex; gap: 10px; margin-top: 20px; }
      input { flex: none; margin-top: 3px; width: 17px; height: 17px; accent-color: #06f; }
      button { font: inherit; font-weight: 650; border: 1px solid #ffffff30; background: #0b111c; border-radius: 10px; padding: 12px 18px; color: white; }
      button, label { cursor: pointer; }
      button:disabled { opacity: .6; cursor: wait; }
      .primary { flex: 1; background: #165edc; }
    `}</style>
  </dialog>
}

export default function RegularAdminPage() {
  const router = useRouter()
  const [board, setBoard] = useState<Board | null>(null)
  const [billingOpen, setBillingOpen] = useState<boolean>()
  const bills = board?.billing ?? []
  const reviews = bills.filter(bill => bill.status === 'review' || bill.delayed)
  const closedCount = bills.filter(bill => bill.status === 'closed').length
  const paidCount = bills.filter(bill => bill.status === 'paid').length
  const billingVisible = billingOpen ?? reviews.length > 0
  const delayedRosters = board?.registrations.filter(row => row.rosterDelayed).length ?? 0
  const lmsReviews = board?.registrations.filter(row => row.lms?.status === 'review' || row.lms?.tagState === 'review').length ?? 0
  const discordReviews = board?.registrations.filter(row => row.discord?.status === 'review' || row.discord?.status === 'invite_delayed').length ?? 0
  const [filter, setFilter] = useState('전체')
  const visible = board?.registrations.filter(registrationFilters[filter]) ?? []
  const [linkTarget, setLinkTarget] = useState<Registration | null>(null)
  const [editing, setEditing] = useState<Registration | null>(null)
  const [modified, setModified] = useState('')
  const options = board ? courses(board) : []
  const [loadError, setLoadError] = useState('')
  const [updatedAt, setUpdatedAt] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  const activeRead = useRef<AbortController | null>(null)
  const [draft, setDraft] = useState(initial)
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null)
  const [saved, setSaved] = useState<{ id: string; duplicate: boolean } | null>(null)
  const savedRow = saved && board?.registrations.find(row => row.id === saved.id)
  const [error, setError] = useState('')
  const [uncertain, setUncertain] = useState(false)
  const [saving, setSaving] = useState(false)
  const submitting = useRef(false)
  const [changingRecovery, setChangingRecovery] = useState(false)
  const guardianAck = useRef<{key:string;token:string}|null>(null)
  const [recoveryError, setRecoveryError] = useState('')
  const paused = !!confirmation || saving || !!linkTarget || !!editing || changingRecovery
  const savedId = saved?.id

  const cancelRead = useCallback(() => {
    activeRead.current?.abort()
    activeRead.current = null
  }, [])

  async function changeRecovery(row: Registration, recheck = false) {
    if (paused || !row.recovery) return
    const stop = !row.recovery.paused
    const resumeSetup = recheck && row.recovery.canResumeSetup === true
    const notice = resumeSetup
      ? '연결된 디스코드 계정과 서버 상태를 다시 확인하고 누락된 학생 역할과 개인관리방 개설만 진행할까요? 초대는 다시 발급하지 않습니다.'
      : recheck
      ? '연결된 디스코드 계정, 학생 역할과 관리방 접근 권한을 다시 확인할까요? 역할을 부여하거나 방을 새로 만들지 않습니다.'
      : row.recovery.beforeIssue
      ? stop ? '이 학생의 첫 안내 알림톡과 디스코드 연결을 보류할까요? 대치온 등록은 계속됩니다.'
        : '알림톡 수신 번호를 확인하셨나요? 첫 안내 발송과 디스코드 연결을 다시 허용합니다.'
      : stop
      ? '홈페이지의 디스코드 연결과 재발급을 중지할까요? 기존 전용 링크와 접속 세션이 만료됩니다. 디스코드 역할 회수와 방 정리는 별도로 진행해 주세요.'
      : '수강 및 계정 상태를 확인하셨나요? 연결과 재발급을 다시 허용합니다. 만료된 알림톡 링크는 복원되지 않습니다.'
    if (!window.confirm(row.studentName + ' · ' + row.studentKey + ' · ' + row.classLabel + '\n' + notice)) return
    cancelRead()
    setChangingRecovery(true)
    setRecoveryError('')
    try {
      const response = await fetch(endpoint + '/discord', {
        method: 'PATCH', cache: 'no-store', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ registrationId: row.id, studentKey: row.studentKey, ...(resumeSetup ? {resumeSetup:true} : recheck ? { recheck: true } :
          { paused: stop, beforeIssue:row.recovery.beforeIssue }) }),
      })
      const result = await response.json()
      if (!response.ok || (recheck ? !result.recheck : result.paused !== stop))
        setRecoveryError(result?.error || '디스코드 연결 상태를 확인해 주세요.')
    } catch {
      setRecoveryError('변경 결과를 확인하지 못했습니다. 명단을 다시 확인해 주세요.')
    } finally {
      setChangingRecovery(false)
    }
  }

  const refresh = useCallback(async () => {
    if (paused || submitting.current || activeRead.current) return
    const controller = new AbortController()
    activeRead.current = controller
    setRefreshing(true)
    const timer = window.setTimeout(() => controller.abort(), 20000)
    try {
      const res = await fetch(endpoint, { cache: 'no-store', signal: controller.signal })
      if (activeRead.current !== controller) return
      controller.signal.throwIfAborted()
      if (res.status === 401 || res.status === 404) {
        setBoard(null)
        setUpdatedAt('')
        setDraft(initial)
        setSaved(null)
        setError('')
        if (res.status === 401) return router.replace('/admin')
        return setLoadError(disabledMessage)
      }
      const data = await res.json()
      if (activeRead.current !== controller) return
      controller.signal.throwIfAborted()
      if (!res.ok || !Array.isArray(data?.classes) || !Array.isArray(data?.registrations)) {
        setLoadError(data?.error || '정규반 목록을 불러오지 못했습니다.')
        return
      }
      const next: Board = data
      if (savedId && !next.registrations.some(item => item.id === savedId)) {
        setLoadError('저장된 학생이 조회 목록에 아직 없습니다. 다시 등록하지 말고 목록을 새로고침해 주세요.')
        return
      }
      setDraft(previous => {
        if (!previous.course || courses(next).some(c => c.classId === previous.course && c.label === previous.courseLabel)) return previous
        return { ...previous, course: '' }
      })
      setBoard(next)
      setUpdatedAt(boardTime.format(new Date()))
      setLoadError('')
    } catch {
      if (activeRead.current === controller) setLoadError('정규반 목록을 불러오지 못했습니다. 잠시 뒤 다시 시도해 주세요.')
    } finally {
      window.clearTimeout(timer)
      if (activeRead.current === controller) {
        activeRead.current = null
        setRefreshing(false)
      }
    }
  }, [paused, router, savedId])

  useEffect(() => {
    if (paused) return
    // Read again after saving or closing a dialog, including any service updates.
    void refresh()
    const stop = watchVisibleStatus(() => { void refresh() }, { intervalMs: 60000 })
    return () => {
      stop()
      cancelRead()
    }
  }, [paused, refresh, cancelRead])

  function review(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const course = options.find(item => item.classId === draft.course && item.label === draft.courseLabel)
    if (!course) return setError('등록할 온라인 수업 또는 현강 반을 선택해 주세요.')
    const result = readFields(draft, true)
    if (typeof result === 'string') return setError(result)
    if (!('evidence' in result) || !result.evidence) return setError('수강 확정 근거를 확인해 주세요.')
    cancelRead()
    setError('')
    setConfirmation({ key: crypto.randomUUID(), course, student: result.student, manualAccess: draft.manualAccess,
      evidence: result.evidence, checkedBy: result.checkedBy, noticePhone: result.noticePhone })
  }

  async function confirm() {
    if (!confirmation || submitting.current) return
    submitting.current = true
    setSaving(true)
    setError('')
    const { key, checkedBy, student, noticePhone, course, evidence } = confirmation
    try {
      const payload={student,classId:course.classId,checkedBy,evidence,noticePhone,
        ...(confirmation.manualAccess && {manualAccess:true})}
      const res = await postRegistration(endpoint,key,payload,guardianAck)
      if (res.status === 401) return router.replace('/admin')
      if (res.status === 404) {
        setLoadError(disabledMessage)
        setBoard(null)
        setUpdatedAt('')
        setDraft(initial)
        setConfirmation(null)
        setUncertain(false)
        return
      }
      const result = await res.json()
      if (res.status >= 500 || res.status === 408) throw new Error()
      if (!res.ok) {
        setUncertain(false)
        setError(result?.error || '등록 정보를 다시 확인해 주세요.')
        return
      }
      const row: Registration = result?.registration
      if (!row?.id || typeof result.duplicate !== 'boolean') throw new Error()
      setBoard(prev => prev && ({
        ...prev, registrations: [row, ...prev.registrations.filter(item => item.id !== row.id)],
        // An on-site confirmation can take over a web application before its bill is reserved.
        billing: prev.billing?.filter(bill => bill.registrationId !== row.id),
      }))
      setSaved({ id: row.id, duplicate: result.duplicate })
      setConfirmation(null)
      setUncertain(false)
      setDraft(initial)
    } catch {
      // Keep the exact request and key while the server may have committed the registration.
      setUncertain(true)
      setError('저장 결과를 확인하지 못했습니다. 새로 등록하지 말고 아래 버튼으로 같은 요청의 결과를 확인해 주세요.')
    } finally {
      submitting.current = false
      setSaving(false)
    }
  }

  return (
    <main>
      <nav>
        <Link href="/admin/dashboard"><ArrowLeft size={16} aria-hidden /> 대시보드</Link>
        <Link href="/admin/regular/add">정규반 학생 추가</Link>
        <Link href="/admin/classes">수업 관리</Link>
        <button type="button" disabled={paused || refreshing} onClick={refresh}>
          <RefreshCw size={14} aria-hidden /> 목록 새로고침
        </button>
      </nav>
      <h1>정규반 최초 등록</h1>
      <p>관리자가 직접 등록한 학생은 수강을 확정한 날짜가 속한 달의 명단에 기록합니다. 다음 달부터는 실장님이 직접 청구합니다.</p>

      {board && updatedAt && <p className="updated">
        목록 갱신 {updatedAt} (한국 시간) · {paused ? '등록 확인·정보 수정·링크 발급 중에는 자동 갱신을 잠시 멈춥니다.' : '이 화면을 보는 동안 1분마다 갱신합니다.'}
      </p>}
      {loadError && <p role="alert">{loadError}{board && ' 이전 목록을 표시하고 있습니다.'}</p>}
      {!board && !loadError && <p role="status">수업과 등록 내역을 불러오는 중입니다.</p>}
      <AlertSettingsPanel />
      <DeliveryIssues />
      {board && <BillingRecovery onRefresh={() => void refresh()} />}
      {board && <LmsSafeguards onRefresh={() => void refresh()} />}
      {board && <>
        {board.billing && <section aria-labelledby="billing-title" className="billing">
          <h2 id="billing-title">
            <button type="button" aria-expanded={billingVisible} aria-controls="billing-list"
              onClick={() => setBillingOpen(!billingVisible)}>
              홈페이지 첫 청구·결제
              <span className="counts">
                <span data-bill={reviews.length ? 'review' : undefined}>확인 필요 {reviews.length}건</span>
                <span>진행 중 {bills.length - reviews.length - paidCount - closedCount}건</span>
                {closedCount > 0 && <span>신청 종결 {closedCount}건</span>}
                <span>결제 완료 {paidCount}건</span>
              </span>
              <ChevronDown size={18} aria-hidden />
            </button>
          </h2>
          <div id="billing-list" hidden={!billingVisible}>
            {!bills.length ? <p>홈페이지로 접수된 신청이 없습니다.</p> : <>
              <p>발송 결과가 불분명하면 추가 청구 전에 결제선생에서 청구번호를 대조해 주세요.</p>
              <ul aria-label="첫 청구 내역" tabIndex={0}>
                {[...reviews, ...bills.filter(bill => bill.status !== 'review' && !bill.delayed)].map(bill => (
                  <li key={bill.registrationId} data-bill={bill.delayed ? 'review' : bill.status}>
                    <div><strong>{bill.studentName}</strong><p>{bill.studentKey}</p></div>
                    <div>{bill.classLabel}
                      {/^\d{4}$/.test(bill.payerLast4) && <p>청구 수신 010-****-{bill.payerLast4}</p>}
                      {bill.billId && <p>청구번호 {bill.billId}</p>}
                      {bill.status === 'queued' && bill.registrationId && <details>
                        <summary>접수 번호</summary><p>{bill.registrationId}</p>
                      </details>}
                    </div>
                    <div className="status">
                      <strong>{bill.delayed ? (bill.status === 'queued' ? '청구 발송 지연' : '결제 조회 지연') : billStatus[bill.status]}</strong>
                      <p>{bill.total.toLocaleString('ko-KR')}원</p>
                      {bill.paidOn && <p>결제일 {bill.paidOn}</p>}
                    </div>
                    {bill.issue && <p className="issue">{bill.issue}</p>}
                    {bill.status==='closed' && <ClosedCorrection id={bill.registrationId} onRefresh={()=>void refresh()}/>}
                    {bill.closure && bill.billId && <BillClosure registrationId={bill.registrationId}
                      billId={bill.billId} state={bill.closure} onRefresh={() => void refresh()} />}
                  </li>
                ))}
              </ul>
            </>}
          </div>
        </section>}
        <section aria-labelledby="onsite-title">
          <h2 id="onsite-title">{savedRow ? '등록 결과' : confirmation ? '등록 내용 확인' : '학생 직접 등록'}</h2>
          <p className="hint">직접 등록하면 청구서를 보내지 않습니다. 대치온 등록과 첫 안내 알림톡 발송은 각각 자동 연동을 켠 경우에만 진행합니다. 디스코드 개인관리방은 학생이 계정을 연결하고 서버에 입장한 뒤 준비합니다.</p>
          {saved && savedRow ? (
            <>
              <div role="status" className="result">
                <CheckCircle2 size={20} aria-hidden />
                <div>
                  <strong>{saved.duplicate ? '이미 등록된 내역을 확인했습니다.' : '수강 등록을 저장했습니다.'}</strong>
                  <p>{savedRow.studentName} · {savedRow.studentKey} · {monthLabel(savedRow.month)} · {savedRow.classLabel}</p>
                  <p>{savedRow.paid ? '수납 확인' : '수납 미확인'} · 시트 {sheetStatus[savedRow.rosterState]}</p>
                  {savedRow.lms && <p data-lms={savedRow.lms.status}>{lmsSummary(savedRow.lms)}</p>}
                  {savedRow.discord && <p data-discord={savedRow.discord.status}>디스코드 {discordStatus[savedRow.discord.status]}</p>}
                  {savedRow.welcome && <p data-welcome={savedRow.welcome.status}>첫 안내 알림톡 {welcomeStatus[savedRow.welcome.status]}</p>}
                  {savedRow.card && <p data-card={savedRow.card.status}>학생카드 {cardStatus[savedRow.card.status]} · 교재 {textbookLabel(savedRow.card)}</p>}
                </div>
              </div>
              <button className="primary" type="button" onClick={() => setSaved(null)}>다음 학생 등록</button>
            </>
          ) : confirmation ? (
            <>
              <dl>
                <dt>수강 반</dt><dd>{confirmation.course.label}</dd>
                <dt>학생</dt><dd>{confirmation.student.name} · {displayPhone(confirmation.student.studentPhone)}</dd>
                <dt>보호자 연락처</dt><dd>{confirmation.student.guardianPhone ? displayPhone(confirmation.student.guardianPhone) : '입력하지 않음'}</dd>
                <dt>알림톡 수신 번호</dt><dd>{displayPhone(confirmation.noticePhone)}</dd>
                <dt>확인 근거</dt><dd>{confirmation.evidence.reference}</dd>
                <dt>확인 담당자</dt><dd>{confirmation.checkedBy}</dd>
                <dt>수납 상태</dt>
                <dd>{confirmation.evidence.kind === 'receipt'
                  ? `별도 수납 확인 · ${confirmation.evidence.paidOn} · ${confirmation.evidence.amount.toLocaleString('ko-KR')}원`
                  : '명단 확인 · 수납 미확인'}</dd>
              </dl>
              <p className="scope">
                {confirmation.evidence.kind === 'roster' && '수납 미확인 상태에서도 수강을 확정합니다. '}
                {accessScope(onlineCourses(board).some(c=>c.classId===confirmation.course.classId), confirmation.manualAccess)}
                {' '}결제선생 청구서는 발송하지 않습니다.
              </p>
              {error && <p role="alert">{error}</p>}
              <div className="actions">
                <button type="button" disabled={saving || uncertain} onClick={() => { setConfirmation(null); setError('') }}>수정</button>
                <button className="primary" type="button" disabled={saving} onClick={confirm}>
                  {saving ? '저장 중…' : uncertain ? '같은 요청으로 결과 확인' : '수강 등록 확정'}
                </button>
              </div>
            </>
          ) : !options.length && draft === initial ? (
            <p role="status">등록 가능한 수업이 없습니다. 수업 설정과 관리자 등록 허용 여부를 확인해 주세요.</p>
          ) : (
            <form onSubmit={review} autoComplete="off">
              <label>수강 반
                <select required value={draft.course} onChange={e => {
                  const course = options.find(item => item.classId === e.target.value)
                  setDraft({ ...draft, course: course?.classId ?? '', courseLabel: course?.label ?? '' })
                }}>
                  <option value="">온라인 수업 또는 현강 반을 선택해 주세요</option>
                  {options.map(c => <option key={c.classId} value={c.classId}>{c.label}</option>)}
                </select>
                {!options.length
                  ? <span role="status">등록 가능한 수업이 없습니다. 수업 설정과 관리자 등록 허용 여부를 확인해 주세요.</span>
                  : !draft.course && draft.courseLabel && <span role="status">반 정보가 변경되었습니다. 수강 반을 다시 선택해 주세요.</span>}
              </label>
              {draft.course && <AccessChoice online={onlineCourses(board).some(c=>c.classId===draft.course)}
                manual={draft.manualAccess} change={manualAccess => setDraft({ ...draft, manualAccess })} />}
              <RegistrationFields draft={draft} update={patch => setDraft({ ...draft, ...patch })} direct />
              {error && <p role="alert">{error}</p>}
              <button className="primary" type="submit" disabled={!options.length}>등록 내용 확인</button>
            </form>
          )}
        </section>
        <section aria-labelledby="recent-title">
          <h2 id="recent-title">최근 등록 내역</h2>
          {modified && <p role="status">{modified} 등록 정보를 저장했습니다. 시트 반영 상태를 확인해 주세요.</p>}
          {delayedRosters > 0 && <p data-sheet="review">명단 반영 지연 {delayedRosters}건 · 확인 필요 목록에서 해당 월을 확인해 주세요.</p>}
          {lmsReviews > 0 && <p data-lms="review">대치온 확인 필요 {lmsReviews}건</p>}
          {board.discordUnavailable && <p role="alert">디스코드 연결 상태를 조회하지 못했습니다. 설정과 명단 연결을 확인해 주세요.</p>}
          {board.recoveryUnavailable && <p role="alert">디스코드 이어하기와 재발급 상태를 조회하지 못했습니다.</p>}
          {recoveryError && <p role="alert">{recoveryError}</p>}
          {discordReviews > 0 && <p data-discord="review">디스코드 확인 필요 {discordReviews}건</p>}
          {board.followupUnavailable && <p role="alert">학생카드와 첫 안내 알림톡 상태를 조회하지 못했습니다. 재작성이나 재발송을 요청하기 전에 기존 기록을 대조해 주세요.</p>}
          {!board.registrations.length ? <p>저장된 등록 내역이 없습니다.</p> : <>
            {board.registrations.some(item => item.welcome) && <p>첫 안내 알림톡의 ‘발송 접수’는 솔라피가 요청을 받은 상태입니다. 실제 수신 여부는 별도로 확인해 주세요.</p>}
            <div role="group" aria-label="등록 상태 필터" className="filters">
              {Object.entries(registrationFilters).map(([label, matches]) => (
                <button type="button" key={label} aria-pressed={filter === label} onClick={() => setFilter(label)}>
                  {label} <span>{board.registrations.filter(matches).length}</span>
                </button>
              ))}
            </div>
            {!visible.length && <p role="status">선택한 조건에 해당하는 등록 내역이 없습니다.</p>}
            <ul aria-label="등록 내역">
              {visible.map(item => (
                <li key={item.id} className="registration">
                  <div className="student">
                    <strong>{item.studentName}</strong> <span>{item.studentKey}</span>
                    <div>{item.classLabel}</div>
                    <p>{monthLabel(item.month)} · {item.source === 'web' ? '홈페이지' : '직접 등록'}</p>
                    <details>
                      <summary>등록 번호와 처리 정보</summary>
                      <p>등록 번호 <code>{item.id}</code></p>
                      {item.lms?.studentId && <p>대치온 학생 ID <code>{item.lms.studentId}</code></p>}
                      {item.discord?.userId && <p>디스코드 계정 ID <code>{item.discord.userId}</code></p>}
                      {item.discord?.roomId && <p>개인관리방 ID <code>{item.discord.roomId}</code></p>}
                      {item.card?.checkedAt && <p>카드 조회 · {checkedTime(item.card.checkedAt)}</p>}
                      {item.welcome?.recipientLast4 && /^\d{4}$/.test(item.welcome.recipientLast4) && <p>알림톡 수신 010-****-{item.welcome.recipientLast4}</p>}
                      {item.welcome?.at && <p>첫 안내 알림톡 · {checkedTime(item.welcome.at)}</p>}
                      {item.recovery?.at && <p>최근 재발급 요청 · {checkedTime(item.recovery.at)}</p>}
                    </details>
                    <button type="button" className="link-button" disabled={paused || !!loadError}
                      aria-label={item.studentName + ' ' + item.studentKey + ' 등록 정보 수정'}
                      onClick={() => { cancelRead(); setModified(''); setEditing(item) }}>
                      등록 정보 수정
                    </button>
                  </div>
                  <div>
                    <p>{item.paid ? '수납 확인' : '수납 미확인'}</p>
                    <p data-sheet={item.rosterDelayed ? 'review' : item.rosterState}>
                      {item.rosterDelayed ? `${monthLabel(item.month)} 명단 반영 지연 · 월별 탭과 자동 반영 작업을 확인해 주세요.` : `시트 ${sheetStatus[item.rosterState]}`}
                    </p>
                    {item.lms && <p data-lms={item.lms.status}>{lmsSummary(item.lms)}</p>}
                    {item.lms?.status === 'done' && <p data-lms={item.lms.firstVideoVerified ? 'done' : 'pending'}>
                      {item.lms.firstVideoVerified === undefined ? '첫 차시 영상 권한 확인 기록 없음' :
                        item.lms.firstVideoVerified ? '첫 차시 영상 권한 확인' : '권한 설정 당시 첫 차시 영상 없음 · 업로드 후 학생 계정으로 확인'}
                    </p>}
                    {item.lms?.tagState && <p data-lms={item.lms.tagState}>
                      태그 {tagStatus[item.lms.tagState]}{item.lms.tagName && ' · ' + item.lms.tagName}
                    </p>}
                    {item.discord && <p data-discord={item.discord.status==='invite_delayed'?'review':item.discord.status}>디스코드 {discordStatus[item.discord.status]}</p>}
                    {item.recovery?.paused && <p data-discord="expired">{item.recovery.beforeIssue ? '첫 안내 발송 보류 · 번호 확인 후 다시 허용해 주세요.' : '디스코드 연결 중지됨'}</p>}
                  </div>
                  <div>
                    {item.card && <>
                      <p data-card={item.card.status}>학생카드 {cardStatus[item.card.status]}</p>
                      <p data-shipping={item.card.shipping}>교재 {textbookLabel(item.card)}</p>
                    </>}
                    {item.welcome && <p data-welcome={item.welcome.status}>첫 안내 알림톡 {welcomeStatus[item.welcome.status]}</p>}
                    {item.recovery?.status && <p data-welcome={item.recovery.status}>링크 재발급 알림톡 {reissueStatus[item.recovery.status]}</p>}
                    {item.discord?.canIssue && !item.recovery?.paused && <button type="button" className="link-button" disabled={paused || !!loadError || item.recovery?.status === 'sending'}
                      onClick={() => { cancelRead(); setLinkTarget(item) }}>
                      전용 링크 {reissueLink(item.discord) ? '재발급' : '발급'}
                    </button>}
                    {(item.recovery?.canRecheck || item.recovery?.canResumeSetup) && <button type="button" className="link-button" disabled={paused || !!loadError}
                      onClick={() => changeRecovery(item, true)}>{item.recovery.canResumeSetup?'디스코드 최초 연결 재개':'기존 관리방 권한 재확인'}</button>}
                    {item.recovery && <button type="button" className="link-button" disabled={paused || !!loadError}
                      onClick={() => changeRecovery(item)}>
                      {item.recovery.beforeIssue ? '첫 안내 발송' : '디스코드 연결'} {item.recovery.paused ? '다시 허용' : '중지'}
                    </button>}
                  </div>
                  {item.lms?.issue && <p className="issue" data-lms={item.lms.status}>대치온 · {item.lms.issue}</p>}
                  {item.lms?.tagState === 'review' && <p className="issue" data-lms="review">
                    대치온 학생 목록에서 학생 번호와 태그를 대조한 뒤 누락된 태그만 추가해 주세요.
                  </p>}
                  {item.discord?.status === 'invite_expired' && <p className="issue">학생에게 연결 화면의 ‘입장 확인’을 눌러 가입 여부와 새 초대를 확인하도록 안내해 주세요.</p>}
                    {item.discord?.status === 'invite_delayed' && <p className="issue" data-discord="review">초대 발급이 15분 넘게 지연됐습니다. 학생에게 수락을 요청하기 전에 디스코드 연결 작업자의 상태를 확인해 주세요.</p>}
                  {item.discord?.issue && <p className="issue" data-discord={item.discord.status}>디스코드 · {item.discord.issue}</p>}
                  {item.card?.issue && <p className="issue">학생카드 · {item.card.issue}</p>}
                  {item.card?.shipping === 'incomplete' && !item.card.issue && <p className="issue">학생카드 2쪽에서 학생 이름, 우편번호, 주소, 상세주소, 학생 휴대폰 번호 중 빠진 항목을 확인해 주세요.</p>}
                  {item.welcome?.issue && <p className="issue">첫 안내 알림톡 · {item.welcome.issue}</p>}
                </li>
              ))}
            </ul>
          </>}
        </section>
      </>}
      {editing && <EditRegistration row={editing} dismiss={updated => {
        if (updated) setModified(editing.studentKey)
        setEditing(null)
      }} />}
      {linkTarget && <DiscordLinkDialog row={linkTarget} dismiss={() => setLinkTarget(null)} />}
      <style jsx>{`
        main { max-width: 840px; margin: auto; padding: 34px 20px 80px; font-size: 15px; color-scheme: dark; word-break: keep-all; overflow-wrap: anywhere; }
        nav, .actions, button, nav :global(a), .result { display: flex; align-items: center; gap: 8px; }
        nav { justify-content: space-between; margin-bottom: 28px; flex-wrap: wrap; }
        nav :global(a) { color: #9cbfff; text-decoration: none; font-size: 14px; }
        h1 { font-size: 28px; font-weight: 800; letter-spacing: -.03em; }
        h2 { font-size: 20px; font-weight: 750; letter-spacing: -.02em; margin-bottom: 8px; }
        p, dt { color: #aab5c8; font-size: 14px; font-weight: 400; }
        section { margin-top: 24px; border: 1px solid #ffffff1f; background: #ffffff0a; border-radius: 18px; padding: 26px; }
        .scope { color: #b7d1ff; padding: 12px; border-radius: 10px; background: #16356960; }
        .hint { margin-bottom: 22px; }
        .updated { margin-top: 8px; font-size: 13px; font-variant-numeric: tabular-nums; }
        label [role=status] { color: #ffcf85; }
        label { font-size: 14px; font-weight: 600; }
        label { display: grid; gap: 7px; min-width: 0; }
        select, button { border: 1px solid #ffffff30; border-radius: 10px; background: #0b111c; color: #fff; font: inherit; }
        select { padding: 11px 12px; width: 100%; min-width: 0; font-size: 16px; font-weight: 400; }
        select:focus-visible, button:focus-visible { outline: 2px solid #76abff; outline-offset: 2px; }
        form { display: grid; gap: 20px; }
        button { cursor: pointer; padding: 10px 16px; font-weight: 650; justify-content: center; }
        nav button { padding: 8px 12px; font-size: 13px; background: transparent; }
        button:hover { border-color: #80acff; }
        button:disabled { opacity: .5; cursor: default; }
        .primary { flex: 1; padding: 13px 18px; background: linear-gradient(135deg, #005aea, #3676df); border-color: transparent; }
        .primary:hover { filter: brightness(1.1); }
        dl { display: grid; grid-template-columns: auto 1fr; gap: 12px 24px; }
        .actions { margin-top: 20px; }
        .actions button { min-height: 50px; }
        [role=alert] { margin-top: 14px; padding: 12px; border-radius: 10px; background: #ef54541a; color: #ffadb1; }
        .result { padding: 14px; align-items: flex-start; background: #34d17e14; color: #72e9ac; border-radius: 10px; margin-bottom: 18px; }
        .result :global(svg) { flex: none; margin-top: 2px; }
        li { display: grid; grid-template-columns: 1fr 2fr auto; align-items: center; gap: 12px; padding: 16px 0; border-bottom: 1px solid #ffffff1f; }
        li:last-child { border-bottom: none; padding-bottom: 0; }
        li p { font-size: 13px; }
        .status { text-align: right; }
        .billing { padding-block: 16px; }
        .billing h2 { margin: 0; }
        .billing button { display: grid; grid-template-columns: auto 1fr auto; width: 100%; padding: 4px 0; background: none; border: 0; }
        .billing [aria-expanded=true] :global(svg) { transform: rotate(180deg); }
        .counts { display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 4px 14px; font-size: 14px; font-weight: 500; color: #c8d4e5; }
        #billing-list { margin: 12px 0 6px; }
        .billing ul { max-height: 50vh; overflow-y: auto; padding-right: 6px; }
        .billing ul:focus-visible { outline: 2px solid #76abff; outline-offset: 2px; }
        .issue { grid-column: 1 / -1; color: #ffcf85; }
        [data-bill=review] .issue, [data-bill=review] .status strong, .counts [data-bill=review] { color: #ffa7a0; font-weight: 700; }
        [data-bill=uncertain] .status strong { color: #ffcf85; }
        [data-bill=paid] .status strong { color: #72e9ac; }
        [data-card=review], [data-welcome=review], [data-sheet=review], [data-lms=review], [data-discord=review] { color: #ffa7a0; font-weight: 700; }
        [data-card=submitted], [data-welcome=accepted], [data-welcome=restored], [data-sheet=synced], [data-lms=done], [data-discord=ready] { color: #72e9ac; }
        [data-welcome=sending], [data-lms=running], [data-discord=creating], [data-discord=checking] { color: #9cbfff; }
        [data-lms=manual] { color: #ffcf85; }
        [data-card=missing], [data-shipping=incomplete], [data-discord=expired], [data-discord=rules], [data-discord=invite], [data-discord=invite_expired] { color: #ffcf85; }
        .filters { display: flex; flex-wrap: wrap; gap: 6px; margin-block: 16px 4px; }
        .filters button { padding: 8px 11px; font-size: 13px; color: #c8d4e5; }
        .filters span { font-variant-numeric: tabular-nums; }
        .filters [aria-pressed=true] { color: white; background: #17396d; border-color: #80acff; }
        .registration { grid-template-columns: 1.2fr 1fr 1fr; align-items: start; }
        .registration p, .student span { font-size: 14px; }
        .student span { color: #aab5c8; }
        .student div { margin-block: 4px; }
        .link-button { margin-top: 7px; padding: 8px 12px; font-size: 13px; color: #b7d1ff; }
        summary { cursor: pointer; font-size: 13px; color: #9cbfff; }
        code { user-select: all; overflow-wrap: anywhere; }
        @media (max-width: 640px) {
          main { padding: 22px 14px 50px; }
          section { padding: 19px 16px; }
          .billing button { grid-template-columns: 1fr auto; text-align: left; }
          .counts { grid-row: 2; grid-column: 1 / -1; justify-content: flex-start; }
          li { grid-template-columns: 1fr auto; gap: 6px; }
          .billing li div:nth-child(2) { grid-row: 2; grid-column: 1 / -1; }
          .registration { grid-template-columns: 1fr 1fr; gap: 12px; }
          .student { grid-column: 1 / -1; }
          dl { gap: 10px 14px; }
        }
        @media (max-width: 430px) {
          .registration { grid-template-columns: 1fr; }
        }
      `}</style>
    </main>
  )
}

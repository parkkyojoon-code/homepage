'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowUpRight, Check, LockKeyhole, RefreshCw } from 'lucide-react'
import type { DiscordView } from '@/lib/regular/discord-contract'
import { safeCardUrl, safeNotionUrl } from '@/lib/regular/welcome-links'
import { studentPollMs, watchVisibleStatus } from '@/lib/regular/visible-status'
import DiscordRecovery from './DiscordRecovery'
import { discordEntry, type RecoveryReason } from './discord-recovery'
import s from './operon.module.css'
import d from './discord.module.css'

type RequestBody =
  | { action: 'open'; token: string }
  | { action: 'status' | 'login' | 'check' | 'resume' }
  | { action: 'confirm'; userId: string; confirmation: string }

const steps = ['계정 확인', '서버 입장', '개인관리방']
const stage = { login: 0, confirm: 0, checking: 1, invite: 1, rules: 1, creating: 2, ready: 3, review: -1 }
const lms = { pending: '등록 대기', running: '등록 중', review: '학원 확인 필요', done: '등록 완료', manual: '계정 연결 완료 · 수강 권한은 학원에서 별도 설정' }
const reopen = '가장 최근에 받은 수강 안내 또는 링크 재발급 알림톡에서 학생 전용 링크를 다시 열어 주세요.'

const cardStatus = { waiting: '조회 대기', missing: '미제출', review: '대조 필요', submitted: '제출 확인' }

function StudentGuide({ card, cardUrl, notionUrl }: Pick<DiscordView, 'card' | 'cardUrl' | 'notionUrl'>) {
  const [opened, setOpened] = useState(false)
  const notion = safeNotionUrl(notionUrl)
  // A lookup delay or a conflicting response must not prompt another submission.
  const form = card?.status === 'missing' ? safeCardUrl(cardUrl) : null
  const needsDeliveryInfo = (card?.status === 'missing' && card.shipping === 'pending') ||
    (card?.status === 'submitted' && card.shipping === 'incomplete')
  if (!card && !notion) return null
  return <div className={d.guide}>
    {card && <>
      <div className={d.cardHeading}>
        <h2>학생카드와 교재</h2>
        <strong data-card={card.status}>{opened && form ? '제출 여부 확인 중' : cardStatus[card.status]}</strong>
      </div>
      {card.status === 'waiting' && <p>학생카드 제출 여부를 확인하고 있습니다. 이미 제출했다면 다시 작성하지 않아도 됩니다.</p>}
      {card.status === 'review' && <p>학원에서 학생카드를 대조하고 있습니다. 다시 제출하지 말고 학원 실장님께 문의해 주세요.</p>}
      {card.status === 'missing' && <>
        {!opened && <p>{card.shipping === 'pickup' ? '현강 학생도 ' : ''}Google 학생카드를 작성해 주세요.</p>}
        <p className={s.note}>이미 제출했다면 다시 작성하지 마세요. 약 2분마다 제출 여부를 확인합니다.</p>
      </>}
      {card.shipping === 'pickup' && <p>교재는 수업 현장에서 받으세요.</p>}
      {card.status === 'submitted' && card.shipping === 'pending' && <p>교재 배송지를 확인하고 있습니다.</p>}
      {card.status === 'submitted' && card.shipping === 'incomplete' && <p>교재 배송 정보에 빠진 항목이 있습니다. 제출한 학생카드를 수정하기 어려우면 학원 실장님께 문의해 주세요.</p>}
      {needsDeliveryInfo && <p>학생카드 2쪽에 교재를 받을 학생의 이름, 우편번호, 주소, 상세주소, 학생 휴대폰 번호를 모두 적어 주세요.</p>}
      {card.status === 'submitted' && card.shipping === 'provided' && <p>교재 배송 정보가 입력되어 있습니다. 발송 여부는 학원에 문의해 주세요.</p>}
      {card.status !== 'submitted' && <p className={s.note}>학생카드 제출 전에도 수강과 디스코드 연결이 가능합니다.</p>}
      {form && <a className={opened ? s.link : s.secondary} href={form} target="_blank" rel="noopener noreferrer"
        onClick={() => setOpened(true)} onAuxClick={() => setOpened(true)}>
        {opened ? '작성 중인 경우에만 설문 다시 열기' : '학생카드 작성하기'} <ArrowUpRight size={18} aria-hidden />
      </a>}
    </>}
    {notion && <a className={s.link} href={notion} target="_blank" rel="noopener noreferrer">
      학생카드·대치온·과제 제출·첨삭 안내 (공통 노션) <ArrowUpRight size={17} aria-hidden />
    </a>}
  </div>
}

function Invitation({ view }: { view: DiscordView }) {
  const deadline = Date.parse(view.expiresAt ?? '')
  const [expired, setExpired] = useState(() => !(deadline > Date.now()))
  useEffect(() => {
    if (expired) return
    const id = window.setTimeout(() => setExpired(true), deadline - Date.now())
    return () => window.clearTimeout(id)
  }, [deadline, expired])
  if (expired || !view.inviteUrl || !/^https:\/\/(discord\.gg\/|discord\.com\/invite\/)[\w-]+$/.test(view.inviteUrl)) {
    return <>
      <h2>초대를 다시 확인해 주세요</h2>
      <p>초대가 만료됐거나 열 수 없습니다. 입장 확인을 누르면 가입 여부를 조회하고, 아직 입장하지 않았다면 같은 계정으로 새 초대를 준비합니다.</p>
    </>
  }
  return <>
    <h2>서버 초대를 수락해 주세요</h2>
    <p>디스코드 앱에서도 아래 계정으로 로그인했는지 확인하세요. 초대를 수락한 뒤 이 화면으로 돌아와 입장 확인을 눌러 주세요.</p>
    <p className={s.note}>초대는 한국 시간 {new Date(deadline).toLocaleTimeString('ko-KR', { timeZone: 'Asia/Seoul' })}까지 유효합니다.</p>
    <a className={s.primary} href={view.inviteUrl} target="_blank" rel="noopener noreferrer">
      디스코드 초대 열기 <ArrowUpRight aria-hidden size={18} />
    </a>
  </>
}

type DiscordConnectProps = { recoveryEnabled?: boolean; reissueEnabled?: boolean; loginOnly?: boolean }

export default function DiscordConnect({ recoveryEnabled = false, reissueEnabled = false, loginOnly = false }: DiscordConnectProps) {
  const canRecover = recoveryEnabled || reissueEnabled
  const [recovery, setRecovery] = useState<RecoveryReason | null>(null)
  const [view, setView] = useState<DiscordView | null>(null)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(false)
  const [busy, setBusy] = useState(false)
  const [cooldown, setCooldown] = useState(false)
  const [updated, setUpdated] = useState('')
  const pending = useRef<{ controller: AbortController; passive: boolean } | null>(null)
  // Only the browser that opened the original, valid Alimtalk may copy it.
  // Never reconstruct a link from a cookie or put it back in browser history.
  const [handoff, setHandoff] = useState('')
  async function copyForStudent() {
    if (!handoff || view?.status !== 'login' || loginOnly) return
    try {
      await navigator.clipboard.writeText(window.location.origin + '/regular/discord#link=' + handoff)
      setNotice('학생 전용 링크를 복사했습니다. 수강생 본인에게만 전달해 주세요.')
    } catch {
      setNotice('복사하지 못했습니다. 알림톡의 디스코드 연결 버튼을 다시 열거나 학원에 문의해 주세요.')
    }
  }

  const run = useCallback(async (body: RequestBody, passive = false) => {
    // Never drop an explicit login, confirmation or check behind a slow poll.
    if (pending.current) {
      if (passive || !pending.current.passive) return
      pending.current.controller.abort()
    }
    const controller = new AbortController()
    pending.current = { controller, passive }
    const timeout = window.setTimeout(() => controller.abort(), 20000)
    if (!passive) {
      setBusy(true)
      setNotice('')
      setError('')
      setRetry(false)
    }
    try {
      const res = await fetch('/api/regular/discord', {
        method: 'POST', cache: 'no-store', redirect: 'error', signal: controller.signal,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      })
      const data = await res.json()
      if (pending.current?.controller !== controller) return
      if (!res.ok) {
        setHandoff('')
        if (canRecover && res.status === 401) {
          setView(null)
          setError('')
          setRetry(false)
          setRecovery(body.action === 'open' ? 'link' : 'missing')
          return
        }
        const temporary = res.status === 429 || res.status >= 500
        if (!temporary || body.action === 'confirm') setView(null)
        if (res.status === 429) setCooldown(true)
        setRetry((temporary || res.status === 409) && body.action !== 'open')
        setError(data.error || '디스코드 연결 정보를 확인하지 못했습니다.')
        return
      }
      if (body.action === 'login' || body.action === 'resume') {
        setHandoff('')
        const url = new URL(data.url)
        if (url.origin !== 'https://discord.com' || url.pathname !== '/oauth2/authorize') throw new Error()
        window.location.replace(url.href)
        return
      }
      if (!Object.hasOwn(stage, data.status) || !data.classLabel) throw new Error()
      if (data.status !== 'login') setHandoff('')
      else if (body.action === 'open' && !loginOnly) setHandoff(body.token)
      if (body.action === 'check') setCooldown(true)
      setRecovery(null)
      setView(data)
      setUpdated(new Date().toLocaleTimeString('ko-KR', { timeZone: 'Asia/Seoul', hour12: false }))
      setError('')
      setRetry(false)
    } catch {
      if (pending.current?.controller !== controller) return
      // A confirmation may already have succeeded. Read its status before offering any new action.
      if (body.action === 'confirm') setView(null)
      setRetry(body.action !== 'open')
      setError('연결 상태를 확인하지 못했습니다. 잠시 후 다시 확인해 주세요.')
    } finally {
      window.clearTimeout(timeout)
      if (pending.current?.controller === controller) {
        pending.current = null
        setBusy(false)
      }
    }
  }, [canRecover, loginOnly])

  useEffect(() => {
    let mounted = true
    function clear() {
      setHandoff('')
      pending.current?.controller.abort()
      pending.current = null
      setRecovery(null)
      setView(null)
      setUpdated('')
      setBusy(false)
      setCooldown(false)
      setError('')
      setNotice('')
      setRetry(false)
    }
    function start() {
      clear()
      const { hash, search, pathname } = window.location
      if (hash || search) window.history.replaceState(null, '', pathname)
      if (window.self !== window.top) return setError('다른 페이지 안에서는 계정을 연결할 수 없습니다.')
      const entry = discordEntry(hash, search)
      if (entry.action === 'recover') {
        if (canRecover) setRecovery(entry.reason)
        else setError('전용 링크가 올바르지 않습니다.')
        return
      }
      if (entry.action === 'open') return void run(entry)
      void run({ action: 'status' })
      setNotice(entry.notice)
    }
    function restore(event: PageTransitionEvent) {
      if (event.persisted) start()
    }
    // Only the active mount consumes the fragment, including under React Strict Mode.
    queueMicrotask(() => { if (mounted) start() })
    window.addEventListener('hashchange', start)
    window.addEventListener('pagehide', clear)
    window.addEventListener('pageshow', restore)
    return () => {
      mounted = false
      pending.current?.controller.abort()
      pending.current = null
      window.removeEventListener('hashchange', start)
      window.removeEventListener('pagehide', clear)
      window.removeEventListener('pageshow', restore)
    }
  }, [run, canRecover])

  useEffect(() => {
    if (!cooldown) return
    const id = window.setTimeout(() => setCooldown(false), 5000)
    return () => window.clearTimeout(id)
  }, [cooldown])

  const status = view?.status
  const intervalMs = view ? studentPollMs(view) : null
  useEffect(() => {
    if (!status) return
    return watchVisibleStatus(() => { void run({ action: 'status' }, true) },
      { intervalMs: error ? 30000 : intervalMs, maxPolls: 20 })
  }, [status, error, intervalMs, run])

  const disabled = busy || cooldown
  const current = status ? stage[status] : -1
  const account = view?.account
  const confirmation = view?.confirmation
  return <main data-regular-discord className={s.page + ' ' + d.page}>
    <div className={d.wrap}>
      <p className={d.brand}>박교준 수리논술 · 2027년 정규반</p>
      <h1>{loginOnly ? '디스코드 로그인 검수' : '디스코드 개인관리방'}</h1>
      {!loginOnly && current >= 0 && <ol className={d.steps} aria-label="연결 순서">
        {steps.map((name, i) => <li key={name} aria-current={i === current ? 'step' : undefined} data-done={i < current}>
          <span>{i < current ? <Check size={14} aria-label="완료" /> : i + 1}</span>{name}
        </li>)}
      </ol>}
      <section className={s.enroll} aria-live="polite" aria-busy={busy}>
        {notice && <p className={s.warning}>{notice}</p>}
        {error && <p role="alert" className={s.error}>{error}</p>}
        {!view && recovery && <DiscordRecovery reason={recovery} busy={disabled}
          resume={recoveryEnabled ? () => run({ action: 'resume' }) : undefined}
          reissue={reissueEnabled} checkBrowser={() => run({ action: 'status' })} />}
        {!view && !recovery && (!error ? <p>연결 상태를 확인하고 있습니다.</p>
          : retry ? <button className={s.secondary} disabled={disabled} onClick={() => run({ action: 'status' })}>상태 다시 확인</button>
            : <p>{reopen} 문제가 계속되면 학원 실장님께 문의해 주세요.</p>)}
        {view && <>
          {status === 'login' && <>
            <h2>{loginOnly ? '로그인 후 이 화면으로 돌아오세요' : '학생 본인 계정으로 로그인'}</h2>
            {!loginOnly && <details>
              <summary>알림톡을 대신 받으셨나요?</summary>
              <p>수강생 본인에게만 링크를 전달해 주세요. 학생이 본인의 디스코드 계정으로 로그인해야 합니다.</p>
              {handoff ? <button type="button" className={s.secondary} disabled={disabled}
                onClick={copyForStudent}>학생 전용 링크 복사</button>
                : <p>링크를 복사하려면 가장 최근 알림톡의 ‘디스코드 연결’ 버튼을 다시 눌러 주세요.</p>}
            </details>}
            <p>디스코드 계정이 없다면 <a href="https://discord.com/register" target="_blank" rel="noopener noreferrer" className={d.signup}>회원가입</a>과 이메일 인증을 마친 뒤 이 화면으로 돌아오세요.</p>
            {loginOnly ? <p>디스코드 사용자 이름과 계정 ID만 확인합니다. 학생으로 등록하거나 역할과 개인관리방을 만들지 않습니다.</p>
              : <p>디스코드 사용자 이름과 계정 ID를 확인합니다. 본인 계정과 수강 반을 확인한 뒤 연결하면 해당 계정에 반 역할을 부여하고 개인관리방을 엽니다.</p>}
            <button className={s.primary} disabled={disabled} onClick={() => run({ action: 'login' })}>
              디스코드로 로그인 <ArrowUpRight size={18} aria-hidden />
            </button>
          </>}
          {status === 'confirm' && loginOnly && <>
            <h2>디스코드 로그인과 복귀를 확인했습니다</h2>
            <p>이 계정은 학생으로 연결되지 않았습니다. 검수를 마치려면 창을 닫아 주세요.</p>
          </>}
          {status === 'confirm' && !loginOnly && <>
            <h2>학생 본인의 디스코드 계정과 수강 반이 맞나요?</h2>
            <p>연결 후 계정을 직접 바꿀 수 없습니다. 반이 다르면 연결을 멈추고 학원 실장님께 문의해 주세요.</p>
          </>}
          {status === 'checking' && <>
            <h2>서버 가입을 확인하고 있습니다</h2>
            <p>이미 가입한 계정은 초대를 건너뜁니다. 처음 입장하는 경우 여기에 본인 전용 초대가 표시됩니다.</p>
          </>}
          {status === 'invite' && <Invitation key={view.expiresAt} view={view} />}
          {status === 'rules' && <>
            <h2>서버 규칙에 동의해 주세요</h2>
            <p>디스코드에서 박교준 수리논술 서버의 규칙을 읽고 동의한 뒤 이 화면에서 입장 확인을 눌러 주세요.</p>
          </>}
          {status === 'creating' && <>
            <h2>개인관리방을 준비하고 있습니다</h2>
            <p>서버 입장을 확인했습니다. 수강 반과 개인관리방 접근 권한을 확인하면 입장 버튼이 표시됩니다.</p>
          </>}
          {status === 'ready' && <>
            <h2>개인관리방이 준비됐습니다</h2>
            <p>연결한 디스코드 계정으로 개인관리방을 열어 공지와 학습 안내를 확인하세요.</p>
          </>}
          {status === 'review' && <>
            <h2>학원 확인이 필요합니다</h2>
            <p>계정이나 개인관리방을 확인하고 있습니다. 다른 계정으로 다시 신청하지 마시고 학원 실장님께 문의해 주세요.</p>
          </>}
          <dl className={s.details + ' ' + d.details}>
            {account && <div><dt>디스코드 계정</dt><dd><bdi dir="ltr">@{account.username}</bdi></dd></div>}
            <div><dt>수강 반</dt><dd>{view.classLabel}</dd></div>
            {!loginOnly && view.lms && <div><dt>대치온</dt><dd>{lms[view.lms]}</dd></div>}
          </dl>
          {status === 'confirm' && !loginOnly && <>
            {account && confirmation && <button className={s.primary} disabled={disabled}
              onClick={() => run({ action: 'confirm', userId: account.id, confirmation })}>이 계정과 반으로 연결</button>}
            <button className={s.secondary} disabled={disabled} onClick={() => run({ action: 'login' })}>다른 계정으로 로그인</button>
          </>}
          {!loginOnly && (current === 1 || current === 2) && <button className={status === 'invite' ? s.secondary : s.primary}
            disabled={disabled} onClick={() => run({ action: 'check' })}>
            <RefreshCw size={17} aria-hidden /> {current === 1 ? '입장 확인' : '개인관리방 확인'}
          </button>}
          {status === 'ready' && view.roomUrl && /^https:\/\/discord\.com\/channels\/\d+\/\d+$/.test(view.roomUrl) &&
            <a className={s.primary} href={view.roomUrl} target="_blank" rel="noopener noreferrer">
              개인관리방 열기 <ArrowUpRight size={18} aria-hidden />
            </a>}
          {!loginOnly && view.lms && view.lms !== 'done' && view.lms !== 'manual' && <p className={s.note}>대치온 등록 전에도 디스코드는 연결할 수 있습니다.</p>}
          {!loginOnly && (view.lms === 'done' || view.lms === 'manual') && <p className={s.note}>대치온에 학생 번호로 로그인해 주세요. 기존 계정은 기존 비밀번호를 사용하고, 새 계정은 학생 번호 끝 4자리로 로그인한 뒤 비밀번호를 변경해 주세요.</p>}
          {!loginOnly && <StudentGuide card={error ? undefined : view.card} cardUrl={view.cardUrl} notionUrl={view.notionUrl} />}
          <div className={d.refresh}>
            <span>{error ? '최근 상태를 확인하지 못했습니다.' : '마지막 확인 ' + updated}</span>
            <button type="button" disabled={disabled} onClick={() => run({ action: 'status' })}>
              <RefreshCw size={15} aria-hidden /> 등록 상태 새로고침
            </button>
          </div>
        </>}
      </section>
      <p className={d.privacy}><LockKeyhole size={15} aria-hidden />전용 링크는 수강생 본인만 사용해 주세요. 학원에 등록한 연락처는 디스코드 채팅에 올리지 마세요.</p>
    </div>
  </main>
}

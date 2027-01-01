'use client'

import { useEffect, useRef, useState, type FormEvent } from 'react'
import { ArrowUpRight, ChevronDown, MessageSquareText } from 'lucide-react'
import { reissueWaitMs, requestStudentLink, type RecoveryReason } from './discord-recovery'
import s from './operon.module.css'
import d from './discord.module.css'

const guidance: Record<RecoveryReason, string> = {
  missing: '이 브라우저에 이어갈 연결 정보가 없습니다.',
  link: '학생 전용 링크가 만료됐거나 이미 사용됐습니다. 이 브라우저에서 연결 중이었다면 이전 화면을 확인해 보세요.',
  unlinked: '이 계정으로 이어갈 수 없습니다. 처음 연결한 디스코드 계정인지 확인해 주세요.',
  'resume-cancelled': '로그인을 취소했습니다. 연결했던 계정으로 다시 로그인해 주세요.',
  'resume-failed': '로그인을 마치지 못했습니다. 같은 브라우저에서 다시 시도해 주세요.',
}

const results = {
  name: '수강 신청 때 등록한 학생 이름을 입력해 주세요.',
  phone: '010으로 시작하는 학생 본인 휴대폰 번호 11자리를 입력해 주세요.',
  submitted: '요청을 접수했습니다. 정보가 일치하고 재발급이 가능한 경우 등록된 알림톡 수신 번호로 보내드립니다. 가장 최근 알림톡으로 연결해 주세요.',
  limited: '재발급 요청이 많습니다. 이미 도착한 알림톡을 확인해 주세요.',
  disabled: '현재 전용 링크 재발급을 이용할 수 없습니다. 학원 실장님께 문의해 주세요.',
  uncertain: '요청 결과를 확인하지 못했습니다. 다시 요청하기 전에 도착한 알림톡을 확인해 주세요.',
}

type Result = keyof typeof results
type Props = {
  reason: RecoveryReason
  busy: boolean
  resume?: () => void
  reissue: boolean
  checkBrowser: () => void
}

export default function DiscordRecovery({ reason, busy, resume, reissue, checkBrowser }: Props) {
  const student = useRef<HTMLInputElement>(null)
  const phone = useRef<HTMLInputElement>(null)
  const pending = useRef<AbortController | null>(null)
  const [sending, setSending] = useState(false)
  const [result, setResult] = useState<Result | null>(null)
  const [waiting, setWaiting] = useState(false)

  useEffect(() => () => {
    pending.current?.abort()
    pending.current = null
  }, [])

  useEffect(() => {
    if (!waiting) return
    const timer = window.setTimeout(() => setWaiting(false), reissueWaitMs)
    return () => window.clearTimeout(timer)
  }, [waiting])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || waiting || pending.current || !student.current || !phone.current) return
    const form = event.currentTarget
    const controller = new AbortController()
    pending.current = controller
    setSending(true)
    setResult(null)
    const timer = window.setTimeout(() => controller.abort(), 20000)
    try {
      const outcome = await requestStudentLink(student.current.value, phone.current.value, controller.signal)
      if (pending.current !== controller) return
      setResult(outcome)
      if (outcome === 'name' || outcome === 'phone') {
        const invalid = outcome === 'name' ? student : phone
        invalid.current?.focus()
      } else {
        form.reset()
        if (outcome !== 'disabled') setWaiting(true)
      }
    } finally {
      window.clearTimeout(timer)
      if (pending.current === controller) {
        pending.current = null
        setSending(false)
      }
    }
  }

  const disabled = busy || sending
  return <div className={d.recovery}>
    <h2>디스코드 연결 이어하기</h2>
    <p>{guidance[reason]}</p>
    {reason === 'link' && <button type="button" className={s.secondary} disabled={disabled} onClick={checkBrowser}>
      이 브라우저에서 이어하기
    </button>}
    {resume && <div className={d.recoverAccount}>
      <h3>이미 계정을 연결했다면</h3>
      <p>처음 연결한 디스코드 계정으로 로그인해 주세요. 초대를 수락한 뒤에는 같은 브라우저의 이 화면으로 돌아오세요.</p>
      <button type="button" className={s.primary} disabled={disabled} onClick={resume}>
        디스코드로 로그인해 이어하기 <ArrowUpRight size={18} aria-hidden />
      </button>
    </div>}
    {reissue && <details className={d.reissue}>
      <summary><MessageSquareText size={19} aria-hidden /><span>학생 전용 링크 다시 받기</span><ChevronDown size={19} aria-hidden /></summary>
      <p>수강이 확정된 뒤 아직 계정을 연결하지 않은 학생만 요청해 주세요. 이미 연결한 계정은 바뀌지 않습니다.</p>
      <form autoComplete="off" method="post" onSubmit={submit}>
        <label className={s.field}>학생 이름
          <input type="text" ref={student} required maxLength={80} autoComplete="off" placeholder="수강 신청 시 등록한 이름"
            readOnly={disabled || waiting} aria-invalid={result === 'name'} />
        </label>
        <label className={s.field}>학생 본인 휴대폰 번호
          <input type="tel" ref={phone} required maxLength={40} autoComplete="off" placeholder="010-0000-0000"
            readOnly={disabled || waiting} aria-invalid={result === 'phone'} />
        </label>
        <p className={s.note}>보호자나 다른 번호로 알림톡을 받더라도 학생 확인에는 학생 본인 번호를 입력해 주세요. 링크는 등록된 알림톡 수신 번호로만 발송됩니다.</p>
        <p className={s.note}>재발급은 5분 간격으로 하루 최대 3회까지 가능합니다.</p>
        <button type="submit" className={s.secondary} disabled={disabled || waiting}>
          {sending ? '요청 중…' : waiting ? '재요청 대기 중' : '알림톡으로 링크 받기'}
        </button>
        {result && <p role={result === 'submitted' ? 'status' : 'alert'} className={result === 'submitted' ? d.received : s.warning}>
          {results[result]}
        </p>}
      </form>
    </details>}
    <p className={s.note}>학생 번호나 알림톡 수신 번호가 바뀌었거나, 수강 반이나 연결한 계정이 다르면 학원 실장님께 문의해 주세요.</p>
  </div>
}

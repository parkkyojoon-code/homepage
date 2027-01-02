import Link from 'next/link'
import { useRef, useState, type FormEvent, type ReactNode } from 'react'
import { ArrowRight, CheckCircle2 } from 'lucide-react'
import { operon, operonId, type PublicOffer, type PublicQuote } from '@/lib/regular/public'
import { matchesOffer } from './regular-product'
import { OperonFees, type Selection } from './OperonEnrollment'
import s from './operon.module.css'

type Recipient = 'guardian' | 'student' | 'other'
const blank = {
  name: '', phone: '', guardian: '', payer: '', recipient: 'guardian' as Recipient,
  notice: '', noticeRecipient: 'student' as Recipient, privacy: false, payment: false,
}
const clean = (value: string) => value.replace(/[ -]/g, '')
const asPhone = (value: string) => value.replace(/^(010)(\d{4})(\d{4})$/, '$1-$2-$3')
const valid = (value: string) => /^010\d{8}$/.test(value)
const receiptMessages = {
  processing: '청구서 발송을 확인하고 있습니다. 잠시 후 다시 확인해 주세요.',
  waiting: '청구서가 발송되었습니다. 이미 결제했다면 다시 결제하지 말고 잠시 후 상태를 확인해 주세요.',
  review: '학원의 확인이 필요합니다. 추가 신청이나 결제 전에 학원으로 문의해 주세요.',
  paid: '첫 달 결제가 확인되었습니다. 신청할 때 선택한 번호로 수강 안내 알림톡을 보내드립니다.',
  onsite: '학원에서 현장 등록을 확인했습니다. 홈페이지에서 추가로 결제할 필요가 없습니다.',
  closed: '이 신청은 미결제 청구서 파기 확인 후 종결되었습니다. 다시 신청하려면 수업 목록에서 새로 시작해 주세요.',
}
type ReceiptStatus = keyof typeof receiptMessages

interface Review {
  request: {
    student: { name: string; studentPhone: string; guardianPhone: string | null }
    payerPhone: string
    noticePhone: string
    version: string
    classId: string
  }
  quote: PublicQuote
  key: string
}

export default function OperonApplication({ endpoint, offer, choice, picker, refreshOffer }: {
  endpoint: string
  offer: PublicOffer
  choice: Selection
  picker: ReactNode
  refreshOffer: (next: PublicOffer, message: string) => void
}) {
  const [draft, setDraft] = useState(blank)
  const [review, setReview] = useState<Review | null>(null)
  const [receipt, setReceipt] = useState<{ duplicate: boolean; status?: ReceiptStatus } | null>(null)
  const [error, setError] = useState('')
  const [uncertain, setUncertain] = useState(false)
  const [saving, setSaving] = useState(false)
  const busy = useRef(false)
  const title = useRef<HTMLHeadingElement>(null)
  const courseName = offer.details?.name ?? operon.name
  const guardianPhone = clean(draft.guardian) || null
  const hasGuardian = !!guardianPhone && valid(guardianPhone)
  // Keep an explicit student/other choice when the guardian's number is edited.
  const recipient = draft.recipient === 'guardian' && !hasGuardian ? 'student' : draft.recipient

  function showStep() {
    title.current?.focus({ preventScroll: true })
    title.current?.scrollIntoView({ block: 'start' })
  }

  function edit() {
    setReview(null)
    setError('')
    setUncertain(false)
    showStep()
  }

  async function checkPayment() {
    if (!receipt || !review || offer.preview || busy.current) return
    busy.current = true
    setSaving(true)
    setError('')
    try {
      const res = await fetch(endpoint, {
        method: 'POST', cache: 'no-store',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': review.key },
        body: JSON.stringify({ action: 'status', snapshot: review.quote.snapshot }),
        signal: AbortSignal.timeout(10000),
      })
      if (!res.ok) throw new Error()
      const { status } = await res.json()
      if (typeof status !== 'string' || !Object.hasOwn(receiptMessages, status)) throw new Error()
      setReceipt({ ...receipt, status: status as ReceiptStatus })
    } catch {
      setError('결제 상태를 확인하지 못했습니다. 다시 신청하거나 결제하지 말고 잠시 후 확인해 주세요.')
    } finally {
      busy.current = false
      setSaving(false)
    }
  }

  async function send(request: Review['request'], confirmed?: Review) {
    if (busy.current || (confirmed && (offer.preview || !offer.accepting))) return
    busy.current = true
    setSaving(true)
    setError('')
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(confirmed ? { 'Idempotency-Key': confirmed.key } : {}) },
        body: JSON.stringify(confirmed
          ? { ...request, action: 'register', snapshot: confirmed.quote.snapshot, agreed: true }
          : { ...request, action: 'quote' }),
        signal: AbortSignal.timeout(30000),
      })
      if (res.status >= 500 || res.status === 408) throw new Error()
      const data = await res.json()
      if (!res.ok) {
        if (res.status === 409 && matchesOffer(data.offer, offer.productId ?? operonId, offer.preview)) {
          edit()
          setDraft(value => ({ ...value, payment: false }))
          refreshOffer(data.offer, data.error || '수업 정보가 바뀌었습니다. 수강 방식과 반, 금액을 다시 확인해 주세요.')
          return
        }
        setError(data.error || '신청 정보를 다시 확인해 주세요.')
        return
      }
      if (confirmed) {
        if (typeof data.duplicate !== 'boolean') throw new Error()
        setReceipt({ duplicate: data.duplicate })
        setDraft(blank)
      } else {
        if (!data.quote?.snapshot) throw new Error()
        setReview({ request, quote: data.quote, key: crypto.randomUUID() })
      }
      showStep()
    } catch {
      // A timeout after registration may mean the request was already saved.
      // Keep the original payload and idempotency key, including on subsequent retries.
      if (confirmed) setUncertain(true)
      setError(confirmed
        ? '접수 결과를 확인하지 못했습니다. 새 신청서를 작성하지 말고 아래 버튼으로 같은 신청을 다시 확인해 주세요.'
        : '신청 내용을 확인하지 못했습니다. 잠시 후 다시 시도해 주세요.')
    } finally {
      busy.current = false
      setSaving(false)
    }
  }

  function check(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (review || !choice.classId) return setError('수강 방식과 반을 선택해 주세요.')
    const name = draft.name.trim().replace(/\s+/g, ' ')
    const studentPhone = clean(draft.phone)
    const payerPhone = recipient === 'other' ? clean(draft.payer) : recipient === 'guardian' ? guardianPhone : studentPhone
    const noticePhone = draft.noticeRecipient === 'other' ? clean(draft.notice)
      : draft.noticeRecipient === 'guardian' ? guardianPhone : studentPhone
    if (!name) return setError('학생 이름을 입력해 주세요.')
    if (!valid(studentPhone) || (guardianPhone && !hasGuardian) || !payerPhone || !valid(payerPhone)) {
      return setError('전화번호는 010으로 시작하는 11자리로 입력해 주세요.')
    }
    if (studentPhone === guardianPhone) return setError('학생과 보호자 번호가 같으면 보호자 연락처를 비워 주세요.')
    if (!noticePhone || !valid(noticePhone)) return setError('알림톡을 받을 번호를 확인해 주세요. 010으로 시작하는 11자리 번호가 필요합니다.')
    if (!draft.payment || !draft.privacy) return setError('필수 확인 항목을 확인해 주세요.')
    void send({ student: { name, studentPhone, guardianPhone }, payerPhone, noticePhone, classId: choice.classId, version: offer.version })
  }

  function field(key: 'name' | 'phone' | 'guardian' | 'payer' | 'notice', label: string) {
    return <label className={s.field}>{label}
      <input required={key !== 'guardian'} type={key === 'name' ? 'text' : 'tel'} autoComplete="off"
        maxLength={key === 'name' ? 80 : 40} value={draft[key]} onChange={e => setDraft({ ...draft, [key]: e.target.value })}
        placeholder={key === 'name' ? '학생 본명' : '010-0000-0000'}/>
    </label>
  }

  return <section className={s.application}>
    <h1 ref={title} tabIndex={-1} className={s.pageTitle}>
      {receipt ? '신청 접수 내역' : review ? '신청 내용 확인' : courseName + ' 신청'}
    </h1>
    {review ? <div className={s.review}>
      {receipt ? <div className={s.received}>
        <CheckCircle2 size={28} aria-hidden/>
        <h2>{receipt.status === 'closed' ? '종결된 신청입니다.' : receipt.duplicate ? '이미 접수된 신청입니다.' : '신청이 접수되었습니다.'}</h2>
        {receipt.duplicate && <p>추가 신청은 접수하지 않았습니다.</p>}
        <div role="status" className={receipt.status === 'review' ? s.warning : s.note}>
          {receipt.status ? receiptMessages[receipt.status] : '결제선생 청구서로 결제한 뒤 이 화면에서 수납 여부를 확인할 수 있습니다. 다시 신청할 필요는 없습니다.'}
        </div>
        {error && <div className={s.error} role="alert">{error}</div>}
        {receipt.status !== 'paid' && receipt.status !== 'onsite' && receipt.status !== 'closed' &&
          <button type="button" className={s.primary} disabled={saving} onClick={checkPayment}>
            {saving ? '확인 중…' : '결제 상태 확인'}
          </button>}
      </div> : review.request.noticePhone !== review.request.student.studentPhone
        ? <p className={s.warning}>학생 전용 디스코드 연결 링크를 {asPhone(review.request.noticePhone)} 번호로 보냅니다.
            재발급 시에도 같은 번호로 보내니 학생에게만 링크를 전달할 분의 카카오톡 번호가 맞는지 확인해 주세요.</p>
        : <p className={s.note}>학생 이름과 연락처, 청구서와 알림톡을 받을 번호를 각각 확인해 주세요.</p>}
      <h2>{courseName}</h2>
      <dl className={s.details}>
        <div><dt>수강 반</dt><dd>{review.quote.mode === 'offline' && '현강 · '}{review.quote.classLabel}</dd></div>
        {review.quote.mode === 'online' && <div><dt>{receipt ? '온라인 수강 범위' : '결제 확인 즉시 개방'}</dt><dd>첫 차시(1~4주) · 공통 자료실</dd></div>}
        {!receipt && <>
          <div><dt>학생 이름</dt><dd>{review.request.student.name}</dd></div>
          <div><dt>학생 본인 번호</dt><dd>{asPhone(review.request.student.studentPhone)}</dd></div>
          <div><dt>보호자 번호</dt><dd>{review.request.student.guardianPhone ? asPhone(review.request.student.guardianPhone) : '입력하지 않음'}</dd></div>
        </>}
        {receipt?.status !== 'onsite' && <div><dt>청구서 수신 번호</dt><dd>{asPhone(review.request.payerPhone)}</dd></div>}
        {!receipt && <div><dt>알림톡 수신 번호</dt><dd>{asPhone(review.request.noticePhone)}</dd></div>}
      </dl>
      {receipt?.status !== 'onsite' && <OperonFees amount={review.quote}/>}
      <p className={s.note}>{review.quote.mode === 'online'
        ? '온라인 교재 배송지는 결제 후 학생카드에 입력해 주세요.'
        : '교재는 수업 현장에서 수령해 주세요.'}</p>
      {receipt ? <Link className={s.secondary} href="/classes">수업 목록으로</Link> : <>
        {error && <p className={s.error} role="alert">{error}</p>}
        <div className={s.actions}>
          {!uncertain && <button type="button" className={s.secondary} disabled={saving} onClick={edit}>수정하기</button>}
          {!offer.preview && <button type="button" className={s.primary} disabled={saving}
            onClick={() => send(review.request, review)}>
            {saving ? '접수 확인 중…' : uncertain ? '같은 신청으로 결과 확인' : '신청 확정'}
          </button>}
        </div>
      </>}
    </div> : <form onSubmit={check}>
      <fieldset disabled={saving} className={s.form}>
        <section className={s.enroll}>
          <h2>수강 정보</h2>
          {picker}
        </section>
        <section className={s.contacts}>
          <h2>학생 정보</h2>
          <p className={s.note}>학생 본인 번호는 대치온 로그인과 학생 확인에 사용합니다.</p>
          <div className={s.grid}>
            {field('name', '학생 이름')}
            {field('phone', '학생 본인 번호')}
            {field('guardian', '보호자 번호 (선택)')}
          </div>
          <fieldset className={s.delivery}>
            <legend>청구서 받는 번호</legend>
            <label><input type="radio" name="recipient" value="guardian" disabled={!hasGuardian}
              checked={recipient === 'guardian'} onChange={() => setDraft({ ...draft, recipient: 'guardian', payer: '' })}/>보호자 번호로 받기</label>
            <label><input type="radio" name="recipient" value="student" checked={recipient === 'student'}
              onChange={() => setDraft({ ...draft, recipient: 'student', payer: '' })}/>학생 번호로 받기</label>
            <label><input type="radio" name="recipient" value="other" checked={recipient === 'other'}
              onChange={() => setDraft({ ...draft, recipient: 'other' })}/>다른 번호로 받기</label>
          </fieldset>
          {recipient === 'other' ? <>
            {field('payer', '청구서 수신 번호')}
            <p className={s.note}>청구서 받는 번호를 바꿔도 알림톡 받는 번호는 바뀌지 않습니다.</p>
          </> : !hasGuardian && <p className={s.note}>보호자 번호로 받으려면 위에 보호자 번호를 입력해 주세요.</p>}
          <fieldset className={s.delivery}>
            <legend>수강 안내 알림톡 받는 번호</legend>
            <label><input type="radio" name="noticeRecipient" value="student" checked={draft.noticeRecipient === 'student'}
              onChange={() => setDraft({ ...draft, noticeRecipient: 'student', notice: '' })}/>학생 번호로 받기</label>
            <label><input type="radio" name="noticeRecipient" value="guardian" disabled={!hasGuardian}
              checked={draft.noticeRecipient === 'guardian'} onChange={() => setDraft({ ...draft, noticeRecipient: 'guardian', notice: '' })}/>보호자 번호로 받기</label>
            <label><input type="radio" name="noticeRecipient" value="other" checked={draft.noticeRecipient === 'other'}
              onChange={() => setDraft({ ...draft, noticeRecipient: 'other' })}/>번호 직접 입력</label>
          </fieldset>
          {draft.noticeRecipient === 'other' && field('notice', '알림톡 수신 번호')}
          {draft.noticeRecipient === 'guardian' && !hasGuardian &&
            <p role="alert" className={s.error}>보호자 번호를 입력하거나 알림톡을 받을 다른 번호를 선택해 주세요.</p>}
          <p className={s.note}>수강 안내와 디스코드 연결 링크(재발급 포함)를 받을 카카오톡 번호를 선택해 주세요.
            {draft.noticeRecipient !== 'student' && ' 수신자에게 미리 동의를 받고, 링크는 학생 본인에게만 전달해 주세요.'}</p>
          <div className={s.consents}>
            <label><input type="checkbox" required checked={draft.payment}
              onChange={e => setDraft({ ...draft, payment: e.target.checked })}/>
              첫 달 수강료와 교재비를 납부한 뒤 수강이 확정됨을 확인했습니다. (필수)</label>
            <label><input type="checkbox" required checked={draft.privacy}
              onChange={e => setDraft({ ...draft, privacy: e.target.checked })}/>
              신청·결제·수강 등록 및 알림톡 안내를 위한 개인정보 수집 및 이용에 동의합니다. (필수)</label>
            <div><Link href="/privacy" target="_blank" rel="noopener noreferrer">개인정보 처리방침</Link>
              <Link href="/terms" target="_blank" rel="noopener noreferrer">이용약관 및 환불정책</Link></div>
          </div>
          {error && <p className={s.error} role="alert">{error}</p>}
          <button type="submit" className={s.primary} disabled={saving}>
            {saving ? '확인 중…' : '신청 내용 확인'} <ArrowRight size={18} aria-hidden/>
          </button>
        </section>
      </fieldset>
    </form>}
  </section>
}

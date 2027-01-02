import { BookOpen, Check, MonitorPlay, School } from 'lucide-react'
import { operonId, type PublicOffer, type PublicQuote } from '@/lib/regular/public'
import s from './operon.module.css'

export type Selection = { mode: '' | 'online' | 'offline'; classId: string }
export const noSelection: Selection = { mode: '', classId: '' }
export const won = (amount: number) => amount.toLocaleString('ko-KR') + '원'

export function OperonFees({ amount }: { amount: Pick<PublicQuote, 'tuition' | 'textbookFee' | 'total'> }) {
  return <dl className={s.fees} aria-live="polite">
    <div><dt>첫 달 수강료</dt><dd>{won(amount.tuition)}</dd></div>
    <div><dt>교재비 (필수 포함)</dt><dd>{won(amount.textbookFee)}</dd></div>
    <div><dt>첫 결제 금액</dt><dd>{won(amount.total)}</dd></div>
  </dl>
}

export function OperonEnrollment({ offer, choice, select }: {
  offer: PublicOffer; choice: Selection; select: (next: Selection) => void
}) {
  const sections = offer.sections.filter(section => section.mode === choice.mode)
  const tuition = choice.mode === 'online' ? offer.onlineTuition : offer.offlineTuition
  return <>
    <fieldset className={s.mode}>
      <legend>수강 방식</legend>
      <div className={s.modes}>
        {(['online', 'offline'] as const).map(mode => {
          const options = offer.sections.filter(section => section.mode === mode)
          if (!options.length) return null
          const Icon = mode === 'online' ? MonitorPlay : School
          return <label key={mode}>
            <input type="radio" required name="mode" value={mode} checked={choice.mode === mode}
              onChange={() => select({ mode, classId: mode === 'online' && options.length === 1 ? options[0].classId : '' })}/>
            <Icon size={19} aria-hidden/>
            {mode === 'online' ? '온라인 VOD' : '현강'}
            <Check className={s.checked} size={17} aria-hidden/>
            <strong>{won(mode === 'online' ? offer.onlineTuition : offer.offlineTuition)}</strong>
          </label>
        })}
      </div>
    </fieldset>
    {choice.mode === 'online' && <p className={s.selected}>
      결제가 확인되면 첫 차시(1~4주)와 공통 자료실을 바로 이용할 수 있습니다.
    </p>}
    {(choice.mode === 'offline' || sections.length > 1) && <label className={s.field}>
      {choice.mode === 'offline' ? '캠퍼스 · 수강 반' : '온라인 반'}
      <select required value={choice.classId} onChange={e => select({ mode: choice.mode, classId: e.target.value })}>
        <option value="">수강할 반을 선택해 주세요</option>
        {sections.map(section => <option key={section.classId} value={section.classId}>{section.label}</option>)}
      </select>
    </label>}
    {choice.classId && choice.mode === 'offline' &&
      <p className={s.selected}>{sections.find(section => section.classId === choice.classId)?.label}</p>}
    <div className={s.book}>
      <BookOpen size={20} aria-hidden/>
      <div>{(offer.productId ?? operonId) === operonId
        ? <><strong>오페론 자체 교재 (필수)</strong><p>교재 1권 + 과제장 1권</p></>
        : <strong>정규반 교재 (필수)</strong>}
        {choice.mode && <p>{choice.mode === 'online'
          ? '결제 후 학생카드에 배송지를 입력해 주세요.'
          : '수업 현장에서 교재를 수령합니다.'}</p>}
      </div>
    </div>
    {choice.mode
      ? <OperonFees amount={{ tuition, textbookFee: offer.textbookFee, total: tuition + offer.textbookFee }}/>
      : <p className={s.note}>첫 달 수강료에 필수 교재비 {won(offer.textbookFee)}이 한 번 더해집니다.</p>}
  </>
}

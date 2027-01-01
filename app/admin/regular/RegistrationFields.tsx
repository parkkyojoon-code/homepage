import { displayPhone, resolveNotice, type Fields } from './registration-form'

export default function RegistrationFields({ draft, update, direct, quick, allowExternal }: {
  draft: Fields
  update: (patch: Partial<Fields>) => void
  direct: boolean
  quick?: boolean
  allowExternal?: boolean
}) {
  const recipient = resolveNotice(draft)
  return <div className="registration-fields">
    <div className="fields">
      <label>학생 이름<input required maxLength={80} value={draft.name} onChange={e => update({ name: e.target.value })} /></label>
      <label>학생 본인 번호<input required type="tel" maxLength={40} placeholder="010-0000-0000" value={draft.studentPhone} onChange={e => update({ studentPhone: e.target.value })} /></label>
      <label>보호자 번호 (선택)<input type="tel" maxLength={40} placeholder="010-0000-0000" value={draft.guardianPhone} onChange={e => update({ guardianPhone: e.target.value })} /></label>
    </div>
    <fieldset>
      <legend>알림톡 수신 번호</legend>
      <div className="choices">
        <label><input type="radio" name="notice" checked={draft.recipient === 'student'} onChange={() => update({ recipient: 'student' })} />학생 본인</label>
        <label><input type="radio" name="notice" checked={draft.recipient === 'guardian'} disabled={!draft.guardianPhone.trim()} onChange={() => update({ recipient: 'guardian' })} />보호자</label>
        <label><input type="radio" name="notice" checked={draft.recipient === 'other'} onChange={() => update({ recipient: 'other' })} />직접 입력</label>
      </div>
      {draft.recipient === 'other' && <label>별도 수신 번호
        <input type="tel" required maxLength={40} placeholder="010-0000-0000" value={draft.other} onChange={e => update({ other: e.target.value })} />
      </label>}
      <p>{/^010\d{8}$/.test(recipient) ? '수신 번호 ' + displayPhone(recipient) + ' · ' : ''}학생 전용 디스코드 연결 링크를 안전하게 전달할 번호를 선택해 주세요.</p>
    </fieldset>
    {direct && <>
      <fieldset>
        <legend>수강 확정 근거</legend>
        <div className="choices">
          <label><input type="radio" name="kind" checked={!draft.paid} onChange={() => update({ paid: false, external: false, reference: '', paidOn: '', amount: '' })} />명단 확인</label>
          {allowExternal && <label><input type="radio" name="kind" checked={draft.external} onChange={() => update({ paid: true, external: true, reference: '외부 수납 확인', paidOn: '', amount: '' })} />외부 수납 확인</label>}
          <label><input type="radio" name="kind" checked={draft.paid && !draft.external} onChange={() => update({ paid: true, external: false, reference: '' })} />별도 수납 확인</label>
        </div>
        <p>{draft.external ? '외부에서 수납한 기록입니다. 날짜와 금액도 남기려면 별도 수납 확인을 선택해 주세요.'
          : draft.paid ? '실제로 수납한 날짜와 금액을 증빙 내역과 대조해 주세요.' : '수납 미확인으로 기록해도 수강은 확정됩니다.'}</p>
      </fieldset>
      {draft.paid && !draft.external && <div className="fields">
        <label>수납일<input type="date" required value={draft.paidOn} onChange={e => update({ paidOn: e.target.value })} /></label>
        <label>실제 수납액 (원)<input type="number" inputMode="numeric" required min={1} max={2147483647} step={1} value={draft.amount} onChange={e => update({ amount: e.target.value })} /></label>
      </div>}
      <label>{draft.external ? '확인 근거' : draft.paid ? '수납 증빙 번호 또는 기록 위치' : '확인한 명단 이름과 위치'}
        <input required maxLength={200} value={draft.reference} placeholder={draft.paid ? '영수증 번호 등' : '명단의 날짜, 반, 행 번호 등'} onChange={e => update({ reference: e.target.value })} />
      </label>
    </>}
    {!quick && <label>확인 담당자
      <input required maxLength={40} value={draft.checkedBy} placeholder="직접 확인한 담당자 본인의 이름" onChange={e => update({ checkedBy: e.target.value })} />
    </label>}
    <style jsx>{`
      .registration-fields { display: grid; gap: 18px; min-width: 0; }
      .fields { display: grid; gap: 14px; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); }
      label, legend { font-size: 14px; font-weight: 600; }
      label { display: grid; gap: 7px; min-width: 0; }
      p { color: #aab5c8; font-size: 14px; margin-top: 6px; }
      fieldset { min-width: 0; border: 0; }
      .choices { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 22px; margin: 8px 0; }
      .choices label { display: flex; align-items: center; cursor: pointer; padding: 6px 0; }
      label:has(input:disabled) { opacity: .6; cursor: default; }
      input:focus-visible { outline: 2px solid #76abff; outline-offset: 2px; }
      input:not([type=radio]) { font: inherit; border: 1px solid #ffffff30; border-radius: 10px; background: #0b111c; color: #fff; padding: 11px 12px; width: 100%; min-width: 0; font-size: 16px; font-weight: 400; }
      input[type=radio] { width: 17px; height: 17px; accent-color: #4d8bf5; }
      @media (max-width: 640px) { .fields { grid-auto-flow: row; } }
    `}</style>
  </div>
}

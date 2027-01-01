import { accessScope } from './quick-registration'

export default function AccessChoice({ online, manual, change }: {
  online: boolean; manual: boolean; change: (value: boolean) => void
}) {
  return <div className={manual ? 'manual' : ''}>
    <label>
      <input type="checkbox" checked={manual} onChange={event => change(event.target.checked)} />
      대치온 차시 권한 수동 설정
    </label>
    <p aria-live="polite">{accessScope(online, manual)}</p>
    <style jsx>{`
      div { background: #16356960; padding: 14px; color: #bddaff; border-radius: 10px; }
      .manual { background: #ffb04212; color: #ffcf85; }
      label { display: flex; align-items: center; gap: 9px; font-size: 15px; font-weight: 650; color: #fff; cursor: pointer; }
      input { flex: none; width: 17px; height: 17px; accent-color: #4d8bf5; }
      input:focus-visible { outline: 2px solid #76abff; outline-offset: 2px; }
      p { font-size: 14px; margin: 5px 0 0 26px; }
    `}</style>
  </div>
}

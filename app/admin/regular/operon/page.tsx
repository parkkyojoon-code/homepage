'use client'

import Image from 'next/image'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { Suspense, useEffect, useRef, useState, type FormEvent } from 'react'
import { ArrowLeft, ExternalLink, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { operon, operonId, type OperonBoard, type OperonLecture, type OperonRoomCheck, type OperonSettings, type RegularDetails } from '@/lib/regular/public'
import { cleanDetails, detailsError, initialDetails, productQuery, selectedProductId, settingsApi } from './product-form'
import styles from './operon.module.css'

const won = (value: number) => value.toLocaleString('ko-KR') + '원'
const fees = [
  ['onlineTuition', '온라인 수강료'], ['offlineTuition', '현강 공통 수강료'], ['textbookFee', '필수 교재비'],
] as const
const newClass = () => ({ classId: crypto.randomUUID(), campus: '', schedule: '' })
function blank(productId: string): OperonSettings {
  return {
    ...(productId !== operonId && {details:initialDetails(productId)}),
    onlineTuition: 0, offlineTuition: 0, textbookFee: 0,
    lectureId: '', lessonId: '', classes: [newClass()], offlineLectureIds: [],
  }
}

function validate(settings: OperonSettings, lectures: OperonLecture[]) {
  if (settings.details) {
    const message = detailsError(settings.details)
    if (message) return message
  }
  if (fees.some(([key]) => !Number.isSafeInteger(settings[key]) || settings[key] < 1) ||
      Math.max(settings.onlineTuition, settings.offlineTuition) + settings.textbookFee > 2147483647) {
    return '수강료와 교재비를 원 단위로 입력하고 합계를 확인해 주세요.'
  }
  const valid = lectures.filter(lecture => lecture.opened && lecture.lessons.length > 0)
  const online = valid.find(lecture => lecture.id === settings.lectureId)
  if (!online) return '첫 차시가 있는 개설 중인 온라인 강의를 선택해 주세요.'
  if (online.lessons[0].id !== settings.lessonId) return '대치온의 첫 차시가 바뀌었습니다. 새 첫 차시를 확인한 뒤 설정을 다시 저장해 주세요.'
  if (settings.classes.some(item => !item.campus.trim() || !item.schedule.trim())) {
    return '모든 현강 반에 캠퍼스와 반 이름·요일·시간을 입력해 주세요.'
  }
  const names = settings.classes.map(item =>
    JSON.stringify([item.campus, item.schedule]).normalize('NFC').replace(/\s/g, '').toLowerCase())
  if (new Set(names).size !== names.length) return '같은 캠퍼스에 동일한 반이 두 번 입력됐습니다.'
  if (!settings.offlineLectureIds.length || settings.offlineLectureIds.some(id => !valid.some(l => l.id === id))) {
    return '현강생에게 제공할 정규 강의를 확인해 주세요. 종강했거나 차시가 없는 강의는 선택할 수 없습니다.'
  }
  return ''
}

export default function OperonSettingsPage() {
  return <Suspense fallback={<main className={styles.page}>상품 설정을 불러오는 중입니다.</main>}>
    <ProductRoute />
  </Suspense>
}

function ProductRoute() {
  const search = useSearchParams()
  const productId = selectedProductId(search.getAll('productId'))
  if (!productId) return <main className={styles.page}>
    <Link href="/admin/classes">수업 관리</Link>
    <p role="alert">수업 주소를 확인해 주세요.</p>
  </main>
  const review = search.get('review')
  return <ProductEditor productId={productId} review={review} key={productId + '/' + (review ?? '')} />
}

function ProductEditor({productId, review}: {productId:string; review:string|null}) {
  const router = useRouter()
  const endpoint = settingsApi + productQuery(productId)
  const [board, setBoard] = useState<OperonBoard | null>(null)
  const [draft, setDraft] = useState<OperonSettings | null>(null)
  const [lectures, setLectures] = useState<OperonLecture[] | null>(null)
  const [loadError, setLoadError] = useState('')
  const [catalogError, setCatalogError] = useState('')
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const [showReview, setShowReview] = useState(false)
  const [rooms, setRooms] = useState<OperonRoomCheck[]>([])
  const [checking, setChecking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [uploading, setUploading] = useState(false)
  const saving = useRef(false)

  useEffect(() => {
    const controller = new AbortController()
    async function load() {
      try {
        const response = await fetch(endpoint, { cache: 'no-store', signal: controller.signal })
        if (response.status === 401) return router.replace('/admin')
        const result = await response.json()
        if (controller.signal.aborted) return
        if (!response.ok) return setLoadError(result?.error || '정규반 설정을 불러오지 못했습니다.')
        if (typeof result.published !== 'boolean') throw Error()
        if (review && !result.published) {
          if (review === result.version && result.settings) setShowReview(true)
          else setError('목록을 확인한 뒤 설정이 변경됐습니다. 최신 내용을 확인해 주세요.')
        }
        setBoard(result)
        setDraft(result.settings ?? blank(productId))
      } catch {
        if (!controller.signal.aborted) setLoadError('저장된 설정을 확인할 수 없습니다. 다시 불러와 주세요.')
      }
    }
    void load()
    return () => controller.abort()
  }, [router, endpoint, productId, review])

  useEffect(() => {
    const controller = new AbortController()
    async function load() {
      try {
        const response = await fetch(settingsApi + '/lectures', { cache: 'no-store', signal: controller.signal })
        if (response.status === 401) return router.replace('/admin')
        const data = await response.json()
        if (controller.signal.aborted) return
        if (!response.ok || !Array.isArray(data?.lectures)) throw Error()
        setLectures(data.lectures)
      } catch {
        if (!controller.signal.aborted) setCatalogError('대치온 목록을 불러오지 못했습니다. 연결 상태를 확인한 뒤 다시 시도해 주세요.')
      }
    }
    void load()
    return () => controller.abort()
  }, [reload, router])

  if (!board || !draft) return (
    <main className={styles.page}>
      <Link href="/admin/classes">수업 관리</Link>
      {loadError ? <p role="alert">{loadError} <button type="button" onClick={() => location.reload()}>다시 불러오기</button></p>
        : <p role="status">상품 설정을 불러오는 중입니다.</p>}
    </main>
  )

  const { published, version } = board
  const details = draft.details ?? initialDetails(productId)
  const changed = JSON.stringify(draft) !== JSON.stringify(board.settings)
  const locked = published || busy || showReview
  const catalog = lectures ?? []
  const online = catalog.find(item => item.id === draft.lectureId)
  const firstLesson = online?.opened ? online.lessons[0] : undefined
  const firstChanged = !!firstLesson && firstLesson.id !== draft.lessonId
  const available = catalog.filter(item => item.opened && item.lessons.length > 0)
  const options = [
    ...catalog,
    ...draft.offlineLectureIds.filter(id => !catalog.some(l => l.id === id))
      .map(id => ({ id, name: '조회되지 않는 강의', opened: false, lessons: [] })),
  ]
  const summary = [draft.onlineTuition, draft.offlineTuition].map(value =>
    value && draft.textbookFee ? won(value + draft.textbookFee) : '미입력')
  function edit(change: Partial<OperonSettings>) {
    setDraft(previous => previous && { ...previous, ...change })
    setRooms([])
    setNotice('')
    setError('')
  }

  function editDetails(change: Partial<RegularDetails>) {
    edit({details: {...details, ...change}})
  }

  async function upload(file: File) {
    if (locked || saving.current) return
    if (!['image/jpeg','image/png','image/webp','image/gif'].includes(file.type) || file.size > 5*1024*1024) {
      setError('5MB 이하의 JPG, PNG, WebP, GIF 이미지를 선택해 주세요.')
      return
    }
    saving.current = true
    setBusy(true)
    setUploading(true)
    setNotice('')
    setError('')
    try {
      const body = new FormData()
      body.set('image', file)
      const response = await fetch('/api/admin/regular/products/image?productId=' + encodeURIComponent(productId), {
        method:'POST', body, signal:AbortSignal.timeout(30000),
      })
      if (response.status === 401) return router.replace('/admin')
      const result = await response.json()
      if (!response.ok) return setError(result?.error || '이미지를 업로드하지 못했습니다.')
      if (typeof result.image !== 'string' || !result.image.startsWith('/api/')) throw Error()
      editDetails({image:result.image})
    } catch {
      setError('이미지를 업로드하지 못했습니다. 다시 시도해 주세요.')
    } finally {
      setBusy(false)
      setUploading(false)
      saving.current = false
    }
  }

  async function checkDiscord() {
    if (!version || published || changed || saving.current) return
    saving.current = true
    setBusy(true)
    setChecking(true)
    setRooms([])
    setError('')
    setNotice('')
    try {
      const response = await fetch(endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'check-discord', version }),
        signal: AbortSignal.timeout(20000),
      })
      if (response.status === 401) return router.replace('/admin')
      const result = await response.json()
      if (!response.ok) return setError(result?.error || '디스코드 연결을 확인하지 못했습니다.')
      if (result.version !== version || !Array.isArray(result.rooms) || !result.rooms.length) throw Error()
      setRooms(result.rooms)
    } catch {
      setError('디스코드 연결을 확인하지 못했습니다. 잠시 후 다시 점검해 주세요.')
    } finally {
      setChecking(false)
      setBusy(false)
      saving.current = false
    }
  }

  async function save(action: 'save' | 'publish' | 'hide') {
    if (saving.current || !draft || !board) return
    setError('')
    setNotice('')
    if (action !== 'hide') {
      if (!lectures || published || (action === 'publish' && (changed || !showReview || !version))) return
      const message = validate(draft, lectures)
      if (message) return setError(message)
    }
    saving.current = true
    setBusy(true)
    setRooms([])
    try {
      const settings = action === 'save' && draft.details ? {...draft, details:cleanDetails(draft.details)} : draft
      const response = await fetch(endpoint, {
        method: action === 'hide' ? 'PATCH' : 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(action === 'hide' ? { version } : { version, settings, published: action === 'publish' }),
        signal: AbortSignal.timeout(30000),
      })
      if (response.status === 401) return router.replace('/admin')
      const result = await response.json()
      if (!response.ok) return setError(result?.error || '상품 상태를 저장하지 못했습니다.')
      if (!result.settings || !result.version || typeof result.published !== 'boolean') throw Error()
      setBoard(result)
      setDraft(result.settings)
      setNotice(action === 'hide' ? '비공개로 전환했습니다.' : action === 'publish'
        ? '공개 설정을 저장했습니다.' : '비공개로 저장했습니다. 학생 화면을 미리 확인해 주세요.')
    } catch {
      setError('저장 결과를 확인할 수 없습니다. 저장된 설정을 다시 불러와 주세요.')
    } finally {
      setShowReview(false)
      setBusy(false)
      saving.current = false
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (changed && !locked) void save('save')
  }

  return (
    <main className={styles.page}>
      <nav>
        <Link href="/admin/classes"><ArrowLeft size={16} aria-hidden /> 수업 관리</Link>
        <Link href="/admin/regular">정규반 최초 등록</Link>
      </nav>
      <header className={styles.product}>
        <Image src={details.image} alt="" unoptimized width={96} height={96} />
        <div>
          <p>2027년 · 프로세스1</p>
          <h1>{details.name.trim() || '새 정규반'}</h1>
          {details.duration && <p>{details.duration}</p>}
        </div>
        <span className={styles.badge} data-active={published && board.publicEnabled}>
          {published ? (board.publicEnabled ? '공개 중' : '공개 설정 · 노출 중지') : '비공개'}
        </span>
      </header>
      <form className={styles.form} onSubmit={submit}>
        <div className={styles.settings}>
          <section>
            <h2>수업 정보</h2>
            <p>한 학생은 하나의 정규반에만 등록할 수 있습니다.</p>
            <fieldset disabled={locked}>
              <label>수업명
                <input required maxLength={40} value={details.name} onChange={e => editDetails({name:e.target.value})} />
              </label>
              <label>수업 기간 · 진행 방식
                <input maxLength={120} value={details.duration} placeholder="예) 주 1회 3시간 · 온라인 또는 현강"
                  onChange={e => editDetails({duration:e.target.value})} />
              </label>
              <label>수업 소개
                <textarea rows={4} maxLength={1500} value={details.description}
                  onChange={e => editDetails({description:e.target.value})} />
              </label>
              <label>키워드
                <input value={details.keywords.join(',')} placeholder="쉼표로 구분해 최대 10개까지 입력"
                  onChange={e => editDetails({keywords:e.target.value.split(',')})} />
              </label>
              {!published && <>
                <label>수업 대표 이미지
                  <input type="file" accept="image/jpeg,image/png,image/webp,image/gif" onChange={e => {
                    const file = e.target.files?.[0]
                    e.target.value = ''
                    if (file) void upload(file)
                  }} />
                </label>
                <div className={styles.split}>
                  <p>{uploading ? '업로드 중…' : 'JPG, PNG, WebP, GIF · 최대 5MB'}</p>
                  {details.image !== operon.image && <button type="button"
                    onClick={() => editDetails({image:operon.image})}>기본 이미지로 변경</button>}
                </div>
              </>}
            </fieldset>
          </section>
          <section>
            <h2>수강료와 교재비</h2>
            <p>수강료는 교재비를 제외한 금액으로 입력하세요. 첫 달에만 온라인과 현강에 같은 교재비를 더합니다.</p>
            <p>홈페이지 신청자는 결제일이 속한 달의 명단에 기록합니다. 다음 달부터는 실장님이 직접 청구합니다.</p>
            <fieldset disabled={locked}>
              <div className={styles.fees}>
                {fees.map(([key, text]) => <label key={key}>{text}
                  <span className={styles.price}>
                    <input required inputMode="numeric" aria-label={text} placeholder="금액 입력"
                      value={draft[key] || ''} onChange={e => {
                        const input = e.target.value.trim()
                        const valid = /^(?:\d{0,10}|\d{1,3}(?:,\d{3}){1,3})$/.test(input)
                        edit({ [key]: valid ? Number(input.replaceAll(',', '')) : 0 })
                        if (!valid) setError('금액은 원 단위의 숫자로 입력해 주세요.')
                      }} />
                    <span>원</span>
                  </span>
                </label>)}
              </div>
            </fieldset>
          </section>
          <section>
            <div className={styles.split}>
              <h2>온라인 강의</h2>
              <button type="button" disabled={busy || showReview || (!lectures && !catalogError)}
                onClick={() => {
                  setCatalogError('')
                  setLectures(null)
                  setReload(n => n + 1)
                }}>
                <RefreshCw size={14} aria-hidden /> 강의 새로고침
              </button>
            </div>
            <p>결제가 확인되면 첫 차시(1~4주)와 공통 자료실이 바로 열립니다. 대치온에서 1~4주 강의가 맨 앞에 있는지 확인해 주세요.</p>
            {catalogError ? <p role="alert">{catalogError}</p> : !lectures ? <p role="status">대치온에서 강의를 불러오는 중입니다.</p>
              : !available.length && <p role="alert">차시가 있는 개설 중 강의가 없습니다.</p>}
            <fieldset disabled={locked || !lectures}>
              <label>대치온 강의
                <select required value={draft.lectureId} onChange={e => {
                  const lectureId = e.target.value
                  const first = available.find(l => l.id === lectureId)?.lessons[0]
                  edit({ lectureId, lessonId: first?.id ?? '' })
                }}>
                  <option value="">강의 선택</option>
                  {draft.lectureId && !online && <option disabled value={draft.lectureId}>ID {draft.lectureId} · 조회 필요</option>}
                  {catalog.map(l => <option key={l.id} value={l.id} disabled={!l.opened || !l.lessons.length}>
                    {l.name} · ID {l.id} · {!l.opened ? '종강' : l.lessons.length ? '개설 중' : '차시 없음'}
                  </option>)}
                </select>
              </label>
              {firstLesson && <div role={firstChanged ? 'alert' : 'status'}>
                <strong>대치온 첫 차시</strong>　{firstLesson.name} · ID {firstLesson.id}
                {firstChanged && <>
                  <p>저장된 차시(ID {draft.lessonId})와 다릅니다. {published
                    ? '비공개로 전환한 뒤 차시 순서를 확인해 주세요.'
                    : '위 차시가 1~4주 강의인지 확인한 뒤 다시 저장해 주세요.'}</p>
                  {!published && <button type="button" onClick={() => edit({ lessonId: firstLesson.id })}>
                    새 첫 차시 확인
                  </button>}
                </>}
              </div>}
              {lectures && draft.lectureId && !firstLesson &&
                <p role="alert">첫 차시를 확인할 수 없습니다. 대치온 개설 상태와 차시 목록을 확인해 주세요.</p>}
            </fieldset>
          </section>
          <section>
            <h2>현강 반</h2>
            <p>학생 신청서와 실장님의 현장 등록 화면에 같은 반이 표시됩니다.</p>
            <fieldset disabled={locked}>
              {draft.classes.map((item, index) => (
                <div key={item.classId} className={styles.campus}>
                  <label>캠퍼스
                    <input required value={item.campus} maxLength={80} aria-label={`캠퍼스 ${index + 1}`}
                      onChange={e => edit({ classes: draft.classes.map(c => c === item ? { ...c, campus: e.target.value } : c) })} />
                  </label>
                  <label>반 이름 · 요일 · 시간
                    <input required value={item.schedule} maxLength={160} placeholder="예) A반 · 토요일 10:00~13:00"
                      aria-label={`반 이름 · 요일 · 시간 ${index + 1}`}
                      onChange={e => edit({ classes: draft.classes.map(c => c === item ? { ...c, schedule: e.target.value } : c) })} />
                  </label>
                  {!published && <button type="button" disabled={draft.classes.length === 1}
                    aria-label={`현강 반 ${index + 1} 삭제`}
                    onClick={() => edit({ classes: draft.classes.filter(c => c !== item) })}>
                    <Trash2 size={16} aria-hidden />
                  </button>}
                </div>
              ))}
              {!published && <button type="button" disabled={draft.classes.length >= 40}
                onClick={() => edit({ classes: [...draft.classes, newClass()] })}>
                <Plus size={16} aria-hidden /> 현강 반 추가
              </button>}
            </fieldset>
          </section>
          <section>
            <h2>현강생에게 제공할 정규 강의</h2>
            <p>현강생은 선택한 강의의 모든 차시를 이용합니다. 파이널·특강·검수용 강의를 제외하고 올해 정규 강의만 선택하세요.</p>
            <fieldset className={styles.lectures} disabled={locked || !lectures}>
              <legend>대치온 강의 {draft.offlineLectureIds.length}개 선택</legend>
              {options.map(l => {
                const selected = draft.offlineLectureIds.includes(l.id)
                const available = l.opened && l.lessons.length > 0
                return <label key={l.id} data-selected={selected}>
                  <input type="checkbox" checked={selected} disabled={!selected && (!available || draft.offlineLectureIds.length >= 30)}
                    onChange={e => edit({ offlineLectureIds: e.target.checked
                      ? [...draft.offlineLectureIds, l.id] : draft.offlineLectureIds.filter(id => id !== l.id) })} />
                  <span>{l.name}<small>ID {l.id} · {available ? `개설 중 · ${l.lessons.length}차시`
                    : !catalog.includes(l) ? '조회 필요' : l.opened ? '차시 없음' : '종강'}</small></span>
                </label>
              })}
            </fieldset>
          </section>
        </div>
        <aside>
          <section>
            <h2>첫 달 결제 금액</h2>
            <p>필수 교재비 포함</p>
            <dl>
              <div><dt>온라인</dt><dd>{summary[0]}</dd></div>
              <div><dt>현강</dt><dd>{summary[1]}</dd></div>
            </dl>
            <div className={styles.details}>
              <strong>온라인</strong>
              <p>{online?.name || '강의 미선택'}{draft.lectureId && ` · ID ${draft.lectureId}`}</p>
              {draft.lessonId && <p>{firstLesson && !firstChanged ? '첫 차시 · ' + firstLesson.name : '차시 확인 필요'} · ID {draft.lessonId}</p>}
              <strong>현강 {draft.classes.length}개 반 · 정규 강의 {draft.offlineLectureIds.length}개</strong>
              {draft.offlineLectureIds.map(id => <p key={id}>{catalog.find(l => l.id === id)?.name ?? '조회 필요'} · ID {id}</p>)}
            </div>
            {!board.publicEnabled ? <p className={styles.hint}>홈페이지 노출이 꺼져 있습니다. 공개 설정을 저장해도 학생에게 표시되지 않습니다.</p>
              : !board.intakeEnabled && <p className={styles.hint}>홈페이지 접수가 꺼져 있습니다. 상품을 공개해도 신청은 받지 않습니다.</p>}
            {!published && version && !changed && (
              <div className={styles.rooms}>
                <button type="button" disabled={busy || showReview} onClick={() => void checkDiscord()}>
                  {checking ? '디스코드 확인 중…' : '디스코드 연결 점검'}
                </button>
                {rooms.length > 0 && (
                  <div aria-live="polite">
                    <strong>개인관리방 여유 공간</strong>
                    <ul>
                      {rooms.map(row => (
                        <li key={row.label}>
                          <span>{row.label}</span>
                          <b data-issue={!row.remaining}>{row.remaining === null ? '연결 없음'
                            : row.remaining === 0 ? '공간 부족' : row.remaining + '개'}</b>
                        </li>
                      ))}
                    </ul>
                    {rooms.some(row => !row.remaining)
                      ? <p className={styles.hint}>표시된 반의 캠퍼스 이름과 디스코드 설정을 확인한 뒤 다시 점검해 주세요.</p>
                      : <p>같은 캠퍼스의 여러 반은 표시된 공간을 함께 사용합니다. 공개할 때 다시 확인합니다.</p>}
                  </div>
                )}
              </div>
            )}
            {notice && <p role="status">{notice}</p>}
            {error && <div role="alert">
              <p>{error}</p>
              <button type="button" disabled={busy} onClick={() => {
                if (!changed || confirm('입력한 변경사항을 버리고 마지막 저장 내용을 불러올까요?')) location.reload()
              }}>저장된 설정 다시 불러오기</button>
            </div>}
            <div className={styles.actions}>
              {published ? <>
                <p>수정하려면 먼저 비공개로 전환하세요. 이미 접수된 신청 내용은 유지됩니다.</p>
                <button type="button" disabled={busy} onClick={() => {
                  if (confirm('‘' + details.name + '’ 수업을 비공개로 전환할까요? 홈페이지에서 신규 신청이 중단됩니다.')) void save('hide')
                }}>비공개로 전환</button>
              </> : changed ? <>
                <p>비공개로 저장한 후 학생 화면을 미리 볼 수 있습니다.</p>
                <button className={styles.primary} type="submit" disabled={busy || !lectures}>비공개로 저장</button>
              </> : showReview ? <>
                <p>결제 금액, 온라인 첫 차시(1~4주), 현강 정규 강의 목록을 확인하셨나요?</p>
                <button className={styles.primary} type="button" disabled={busy || !lectures || !firstLesson || firstChanged} onClick={() => void save('publish')}>
                  {busy ? '대치온·디스코드 확인 중…' : '공개 설정 확정'}
                </button>
                <button type="button" disabled={busy} onClick={() => setShowReview(false)}>돌아가기</button>
              </> : (
                <button type="button" disabled={busy || !lectures || !firstLesson || firstChanged} className={styles.primary} onClick={() => {
                  const message = validate(draft, catalog)
                  setError(message)
                  setNotice('')
                  if (!message) setShowReview(true)
                }}>공개하기</button>
              )}
              {board.settings && !changed && <Link href={'/classes/' + productId + '?preview=1'} target="_blank" rel="noopener noreferrer" prefetch={false}>
                학생 화면 미리보기 <ExternalLink aria-hidden size={14} />
              </Link>}
            </div>
          </section>
        </aside>
      </form>
    </main>
  )
}

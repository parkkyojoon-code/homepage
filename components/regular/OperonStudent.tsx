'use client'

import Image from 'next/image'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { useEffect, useState } from 'react'
import { ArrowLeft, ArrowRight, Clock3 } from 'lucide-react'
import { operon, operonId, type PublicOffer } from '@/lib/regular/public'
import { courseLink, matchesOffer, regularEndpoint } from './regular-product'
import { OperonEnrollment, noSelection, type Selection } from './OperonEnrollment'
import OperonApplication from './OperonApplication'
import s from './operon.module.css'

type Stage = 'detail' | 'apply'

export default function OperonStudent({ stage, productId = operonId }: { stage: Stage; productId?: string }) {
  const search = useSearchParams()
  const preview = search.get('preview') === '1'
  const section = search.get('section')
  const version = search.get('version')
  return <OperonScreen key={JSON.stringify([productId, stage, preview, section, version])}
    productId={productId} stage={stage} preview={preview} section={section} version={version}/>
}

function OperonScreen({ productId, stage, preview, section, version }: {
  productId: string; stage: Stage; preview: boolean; section: string | null; version: string | null
}) {
  const [offer, setOffer] = useState<PublicOffer | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [choice, setChoice] = useState<Selection>(noSelection)
  const endpoint = regularEndpoint(productId, preview)

  useEffect(() => {
    const controller = new AbortController()
    async function load() {
      try {
        const res = await fetch(endpoint, { cache: 'no-store', signal: controller.signal })
        const data = await res.json()
        if (controller.signal.aborted) return
        const loaded: PublicOffer = data.offer
        if (!res.ok || !matchesOffer(loaded, productId, preview)) {
          setError(data.error || '현재 수업 정보를 확인할 수 없습니다.')
          return
        }
        const selected = loaded.sections.find(item => item.classId === section)
        if ((version && version !== loaded.version) || (section && (!selected || !version))) {
          setNotice('수업 정보가 변경되었습니다. 반과 금액을 확인하고 수강 방식을 다시 선택해 주세요.')
        } else if (selected) {
          setChoice({ mode: selected.mode, classId: selected.classId })
        }
        setOffer(loaded)
      } catch {
        if (!controller.signal.aborted) setError('수업 정보를 불러오지 못했습니다. 잠시 뒤 다시 시도해 주세요.')
      }
    }
    void load()
    return () => controller.abort()
  }, [endpoint, productId, preview, section, version])

  if (!offer) return <main className={s.page}>
    <div className={s.message}>
      {error ? <><p role="alert">{error}</p><Link href="/classes" className={s.link}>수업 목록으로</Link></>
        : <p role="status">수업 정보를 불러오는 중입니다.</p>}
    </div>
  </main>

  const details = offer.details ?? operon
  const closed = !offer.accepting && !offer.preview
  const picker = <>
    {notice && <p className={s.warning} role="alert">{notice}</p>}
    <p className={s.note}>정규반은 학생 한 명당 한 과정만 신청할 수 있습니다.</p>
    <OperonEnrollment offer={offer} choice={choice} select={next => { setNotice(''); setChoice(next) }}/>
  </>

  return <main className={s.page}>
    <div className={s.container}>
      <Link className={s.link} href={stage === 'detail' ? '/classes' : courseLink('detail', offer, choice.classId)}>
        <ArrowLeft size={16} aria-hidden/>{stage === 'detail' ? '수업 목록' : '수업 상세'}
      </Link>
      {offer.preview && <p className={s.warning} role="status">관리자 미리보기입니다. 신청 내용만 확인할 수 있으며 접수와 청구는 진행되지 않습니다.</p>}
      {stage === 'detail' ? <div className={s.layout}>
        <article className={s.intro}>
          <Image className={s.cover} unoptimized priority src={details.image} alt={details.name} width={1400} height={790}/>
          {productId === operonId && <span className={s.badge}>{operon.badge}</span>}
          <div className={s.introText}>
            <h1>{details.name}</h1>
            {details.duration && <span className={s.duration}><Clock3 size={16} aria-hidden/>{details.duration}</span>}
            {details.description && <p style={{whiteSpace:'pre-line'}}>{details.description}</p>}
            {details.keywords.length > 0 && <ul>{details.keywords.map((word, index) => <li key={index}>{word}</li>)}</ul>}
          </div>
        </article>
        <section id="registration" className={s.enroll} aria-label="수강 신청">
          <h2>수강 신청</h2>
          {picker}
          {closed ? <p className={s.note}>현재 신규 신청을 받지 않습니다.</p>
            : choice.classId
              ? <Link href={courseLink('apply', offer, choice.classId)} className={s.primary}>수업 신청하기 <ArrowRight size={18} aria-hidden/></Link>
              : <p className={s.note}>{choice.mode ? '수강할 반을 선택해 주세요.' : '수강 방식을 선택해 주세요.'}</p>}
        </section>
      </div> : closed ? <p className={s.message} role="status">현재 신규 신청을 받지 않습니다.</p>
        : <OperonApplication endpoint={endpoint} offer={offer} choice={choice} picker={picker}
            refreshOffer={(next, message) => {
              setChoice(noSelection)
              setNotice(message)
              setOffer(next)
            }}/>}
    </div>
  </main>
}

'use client'

import Image from 'next/image'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { useEffect, useState } from 'react'
import { ArrowLeft, ArrowRight, Clock3 } from 'lucide-react'
import { operon, type PublicOffer } from '@/lib/regular/public'
import { OperonEnrollment, noSelection, type Selection } from './OperonEnrollment'
import OperonApplication from './OperonApplication'
import s from './operon.module.css'

type Stage = 'detail' | 'apply'

function courseLink(stage: Stage, offer: PublicOffer, choice: Selection) {
  const query = new URLSearchParams({ version: offer.version })
  if (offer.preview) query.set('preview', '1')
  if (choice.classId) query.set('section', choice.classId)
  return (stage === 'detail' ? '/classes/' : '/apply/') + 'operon-2027?' + query.toString()
}

export default function OperonStudent({ stage }: { stage: Stage }) {
  const search = useSearchParams()
  const preview = search.get('preview') === '1'
  const section = search.get('section')
  const version = search.get('version')
  return <OperonScreen key={JSON.stringify([stage, preview, section, version])}
    stage={stage} preview={preview} section={section} version={version}/>
}

function OperonScreen({ stage, preview, section, version }: {
  stage: Stage; preview: boolean; section: string | null; version: string | null
}) {
  const [offer, setOffer] = useState<PublicOffer | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [choice, setChoice] = useState<Selection>(noSelection)
  const endpoint = '/api/regular/operon' + (preview ? '?preview=1' : '')

  useEffect(() => {
    const controller = new AbortController()
    async function load() {
      try {
        const res = await fetch(endpoint, { cache: 'no-store', signal: controller.signal })
        const data = await res.json()
        if (controller.signal.aborted) return
        const loaded: PublicOffer = data.offer
        if (!res.ok || !loaded || loaded.preview !== preview) {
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
  }, [endpoint, preview, section, version])

  if (!offer) return <main className={s.page}>
    <div className={s.message}>
      {error ? <><p role="alert">{error}</p><Link href="/classes" className={s.link}>수업 목록으로</Link></>
        : <p role="status">수업 정보를 불러오는 중입니다.</p>}
    </div>
  </main>

  const closed = !offer.accepting && !offer.preview
  const picker = <>
    {notice && <p className={s.warning} role="alert">{notice}</p>}
    <OperonEnrollment offer={offer} choice={choice} select={next => { setNotice(''); setChoice(next) }}/>
  </>

  return <main className={s.page}>
    <div className={s.container}>
      <Link className={s.link} href={stage === 'detail' ? '/classes' : courseLink('detail', offer, choice)}>
        <ArrowLeft size={16} aria-hidden/>{stage === 'detail' ? '수업 목록' : '수업 상세'}
      </Link>
      {offer.preview && <p className={s.warning} role="status">관리자 미리보기입니다. 신청 내용만 확인할 수 있으며 접수와 청구는 진행되지 않습니다.</p>}
      {stage === 'detail' ? <div className={s.layout}>
        <article className={s.intro}>
          <Image className={s.cover} unoptimized priority src={operon.image} alt={operon.name} width={1400} height={790}/>
          <span className={s.badge}>{operon.badge}</span>
          <div className={s.introText}>
            <h1>{operon.name}</h1>
            <span className={s.duration}><Clock3 size={16} aria-hidden/>{operon.duration}</span>
            <p>{operon.description}</p>
            <ul>{operon.keywords.map(word => <li key={word}>{word}</li>)}</ul>
          </div>
        </article>
        <section id="registration" className={s.enroll} aria-label="수강 신청">
          <h2>수강 신청</h2>
          {picker}
          {closed ? <p className={s.note}>현재 신규 신청을 받지 않습니다.</p>
            : choice.classId
              ? <Link href={courseLink('apply', offer, choice)} className={s.primary}>수업 신청하기 <ArrowRight size={18} aria-hidden/></Link>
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

'use client'

import Image from 'next/image'
import { useRouter } from 'next/navigation'
import { useEffect, useState } from 'react'
import { operonId, type RegularProductSummary } from '@/lib/regular/public'
import { productQuery, selectedProductId, settingsApi, settingsPage } from '../regular/operon/product-form'
import styles from './regular-products.module.css'

export function ClassTypePicker({onProcess2, onCancel}: {
  onProcess2: () => void
  onCancel: () => void
}) {
  const router = useRouter()
  return (
    <section className={styles.picker} aria-label="수업 종류 선택">
      <div className={styles.heading}>
        <h2>수업 종류 선택</h2>
        <button type="button" onClick={onCancel}>취소</button>
      </div>
      <div className={styles.options}>
        <button type="button" onClick={() => router.push(settingsPage + productQuery('p1-' + crypto.randomUUID()))}>
          <strong>프로세스1 · 정규반</strong>
          <span>대치온 · 디스코드 · 학생카드</span>
        </button>
        <button type="button" onClick={onProcess2}>
          <strong>프로세스2 · 단과 수업</strong>
          <span>대치온 수강 등록</span>
        </button>
      </div>
    </section>
  )
}

const won = (price: number) => price.toLocaleString('ko-KR') + '원'

// This catalog is independent of the sortable Process 2 list and bundle sources.
export default function RegularProducts() {
  const router = useRouter()
  const [products, setProducts] = useState<RegularProductSummary[] | null>(null)
  const [error, setError] = useState('')
  const [busyId, setBusyId] = useState('')
  const [refresh, setRefresh] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    async function load() {
      try {
        const response = await fetch('/api/admin/regular/products', {cache:'no-store', signal:controller.signal})
        if (response.status === 401) return router.replace('/admin')
        const data = await response.json()
        if (controller.signal.aborted) return
        if (!response.ok || !Array.isArray(data?.products) ||
            !data.products.every((row: RegularProductSummary) => row?.details && row.version && selectedProductId([row.productId])))
          throw Error()
        setProducts(data.products)
        setError('')
      } catch {
        if (!controller.signal.aborted) setError('정규반 목록을 불러오지 못했습니다.')
      }
    }
    void load()
    return () => controller.abort()
  }, [refresh, router])

  async function hide(product: RegularProductSummary) {
    if (busyId || !confirm('‘' + product.details.name + '’ 수업을 비공개로 전환할까요? 기존 신청은 유지되고 신규 신청만 중단됩니다.')) return
    setBusyId(product.productId)
    try {
      const res = await fetch(settingsApi + productQuery(product.productId), {
        method:'PATCH', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({version:product.version}), signal:AbortSignal.timeout(20000),
      })
      if (res.status === 401) return router.replace('/admin')
      const data = await res.json()
      if (!res.ok) return setError(data?.error || '정규반 공개 상태를 변경하지 못했습니다.')
      if (data.published !== false || !data.version) throw Error()
      setProducts(current => current?.map(item => item.productId === product.productId
        ? {...item, published:false, version:data.version} : item) ?? null)
    } catch {
      setError('비공개 전환 결과를 확인하지 못했습니다. 목록을 다시 불러와 주세요.')
    } finally {
      setBusyId('')
    }
  }

  return (
    <section className={styles.catalog} aria-label="정규반 목록">
      <div className={styles.heading}>
        <h2>프로세스1 · 정규반</h2>
        <a className={styles.alerts} href="/admin/regular#alerts">운영 알림톡 설정</a>
        <button type="button" disabled={!!busyId || (!products && !error)} onClick={() => {
          setProducts(null)
          setError('')
          setRefresh(n => n+1)
        }}>{error ? '정규반 다시 불러오기' : '새로고침'}</button>
      </div>
      {error && <p role="alert" className={styles.issue}>{error}</p>}
      {!products && !error && <p role="status">정규반을 불러오는 중입니다.</p>}
      {(error || (products && !products.some(item => item.productId === operonId))) &&
        <a className={styles.original} href={settingsPage}>오페론 정규반 설정</a>}
      {products?.map(item => {
        const id = item.productId
        const url = settingsPage + productQuery(id)
        return (
          <article className={styles.item} key={id}>
            <Image src={item.details.image} alt="" width={64} height={48} unoptimized />
            <div className={styles.info}>
              <div className={styles.title}>
                <h3>{item.details.name}</h3>
                <span data-published={item.published}>{item.published ? '공개' : '비공개'}</span>
              </div>
              <p>온라인 {won(item.onlineTuition + item.textbookFee)} · 현강 {won(item.offlineTuition + item.textbookFee)}</p>
              <small>첫 달 교재비 {won(item.textbookFee)} 포함</small>
            </div>
            <div className={styles.controls}>
              <a href={'/classes/' + id + '?preview=1'} target="_blank" rel="noopener noreferrer">미리보기</a>
              <a href={url} title={item.details.name + ' 정규반 설정'}>{item.published ? '설정' : '수정'}</a>
              {item.published
                ? <button type="button" disabled={!!error || !!busyId} onClick={() => void hide(item)}>
                    {busyId === id ? '전환 중…' : '비공개로 전환'}
                  </button>
                : <a className={styles.publish} href={settingsPage + productQuery(id, item.version)}>공개하기</a>}
            </div>
          </article>
        )
      })}
    </section>
  )
}

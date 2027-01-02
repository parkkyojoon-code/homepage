import test from 'node:test'
import assert from 'node:assert/strict'
import { operon, operonId } from '../.regular-build/lib/regular/public.js'
import {
  selectedProductId, productQuery, initialDetails, cleanDetails, detailsError,
} from '../.regular-build/app/admin/regular/operon/product-form.js'

const productId = 'p1-1f6ba970-a168-494c-a447-00bf123a5300'
const revision = '59eeb310-ce28-4258-bd6c-38da0b15e5c9'

test('잘못된 수업 관리 주소가 기존 오페론을 열지 않는다', () => {
  assert.equal(selectedProductId([]), operonId)
  assert.equal(productQuery(operonId), '')
  assert.equal(productQuery(operonId, revision), '?review=' + revision)
  assert.equal(selectedProductId([productId]), productId)
  assert.equal(productQuery(productId, revision), '?productId=' + productId + '&review=' + revision)
  for (const invalid of [[''], ['p1-broken'], [revision], [operonId, productId], [productId, productId]]) {
    assert.equal(selectedProductId(invalid), null)
  }
})

test('새 상품은 오페론 문구를 복사하지 않고 키워드 공백과 빈 항목을 정리한다', () => {
  const original = initialDetails(operonId)
  const draft = initialDetails(productId)
  assert.equal(original.name, operon.name)
  assert.notEqual(original.keywords, operon.keywords)
  assert.equal(draft.name, '')
  assert.equal(draft.description, '')
  const updated = cleanDetails({...draft, name:'  심화 정규반 ', keywords:[' 첨삭', '', '논술  ', ' ']})
  assert.deepEqual(updated.keywords, ['첨삭', '논술'])
  assert.equal(updated.name, '심화 정규반')
  assert.equal(detailsError(updated), '')
  for (const name of ['', '  ', '수업\n제목', '강의 #{이름}', 'https://test.example', '가'.repeat(41)]) {
    assert.ok(detailsError({...updated, name}))
  }
  assert.ok(detailsError({...updated, keywords:Array(11).fill('논술')}))
  assert.ok(detailsError({...updated, keywords:['첨삭'.repeat(17)]}))
})

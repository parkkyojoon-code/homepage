import assert from 'node:assert/strict'
import test from 'node:test'
import { operon, operonId } from '../.regular-build/lib/regular/public.js'
import { courseLink, matchesOffer, regularCards, regularEndpoint } from '../.regular-build/components/regular/regular-product.js'

const a = 'p1-3ddabcdb-2488-48bf-b563-ba1668781714'
const b = 'p1-f756cde5-6829-45af-b798-ab5454367211'
const details = { name:'주말 정규반', duration:'', description:'', keywords:[], image:'/api/images/weekend.jpg' }
const extra = {productId:a, details, published:true, onlineTuition:249900, offlineTuition:600000, textbookFee:15000}

test('수업 목록에서 공개한 정규반의 제목, 이미지, 교재 포함 금액을 각각 표시한다', () => {
  const original = {...extra, productId:operonId, details:operon, onlineTuition:400000, offlineTuition:800000, textbookFee:39000}
  const [first, second, third, ...others] = regularCards([
    original, extra, {...extra, productId:b, onlineTuition:350000}, {...extra, productId:'legacy'},
  ])
  assert.deepEqual(others, [])
  assert.equal(first.id, operonId)
  assert.equal(first.badge, operon.badge)
  assert.deepEqual(first.firstMonthPrices, {online:439000, offline:839000})
  assert.equal(second.badge, undefined)
  assert.equal(second.title, details.name)
  assert.equal(second.thumbnail, details.image)
  assert.equal(second.duration, '정규반')
  assert.equal(second.id, a)
  assert.deepEqual(second.firstMonthPrices, {online:264900, offline:615000})
  assert.equal(third.id, b)
  assert.equal(third.price, 365000)
  assert.deepEqual(regularCards([{...original,published:false}, {...extra,published:false}]), [])
})

test('기존 오페론 주소를 유지하고 다른 상품은 미리보기와 신청 경로 모두에서 고유 번호를 유지한다', () => {
  assert.equal(regularEndpoint(operonId, false), '/api/regular/operon')
  assert.equal(regularEndpoint(operonId, true), '/api/regular/operon?preview=1')
  assert.equal(courseLink('apply', {version:'original',preview:false}, 'online'), '/apply/operon-2027?version=original&section=online')
  assert.throws(() => regularEndpoint('p1-test&preview=1', false))
  for (const productId of [a, b]) {
    for (const preview of [false, true]) {
      const offer = {version:'v1', productId, preview, details}
      const suffix = preview ? '&preview=1' : ''
      assert.equal(regularEndpoint(productId, preview), '/api/regular/operon?productId=' + productId + suffix)
      assert.equal(courseLink('apply', offer, 'offline-A'), '/apply/' + productId + '?version=v1' + suffix + '&section=offline-A')
      assert.equal(courseLink('detail', offer, ''), '/classes/' + productId + '?version=v1' + suffix)
    }
  }
})

test('다른 정규반 응답이나 미리보기 응답으로 신청서를 교체하지 않는다', () => {
  const response = {productId:a, preview:false, details}
  assert.equal(matchesOffer(response, a, false), true)
  assert.equal(matchesOffer(response, b, false), false)
  assert.equal(matchesOffer(response, operonId, false), false)
  assert.equal(matchesOffer({...response,preview:true}, a, false), false)
  assert.equal(matchesOffer({productId:a, preview:false}, a, false), false)
  assert.equal(matchesOffer({preview:false}, a, false), false)
  assert.equal(matchesOffer({preview:false}, operonId, false), true)
})

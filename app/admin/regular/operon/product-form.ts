import { isRegularProductId, operon, operonId, type RegularDetails } from '../../../../lib/regular/public'

export const settingsApi = '/api/admin/regular/operon'
export const settingsPage = '/admin/regular/operon'

// A malformed or repeated identifier must not open the original product for editing.
export function selectedProductId(ids: string[]) {
  if (!ids.length) return operonId
  if (ids.length !== 1) return null
  return isRegularProductId(ids[0]) ? ids[0] : null
}

export function productQuery(productId: string, review?: string) {
  const query = new URLSearchParams()
  if (productId !== operonId) query.set('productId', productId)
  if (review) query.set('review', review)
  return query.size ? '?' + query : ''
}

export function initialDetails(productId: string): RegularDetails {
  const { name, description, duration, keywords, image } = operon
  return productId === operonId
    ? { name, description, duration, keywords: [...keywords], image }
    : { name: '', description: '', duration: '', keywords: [], image }
}

export function cleanDetails(details: RegularDetails): RegularDetails {
  return {
    name: details.name.trim(),
    duration: details.duration.trim(),
    description: details.description.trim(),
    keywords: details.keywords.map(word => word.trim()).filter(Boolean),
    image: details.image,
  }
}

export function detailsError(details: RegularDetails) {
  const {name, keywords} = cleanDetails(details)
  if (!name || name.length > 40 || /#\{|https?:\/\/|[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/iu.test(name)) {
    return '수업명은 링크와 알림톡 변수 없이 40자 이내로 입력해 주세요.'
  }
  if (keywords.length > 10 || keywords.some(word => word.length > 32)) {
    return '키워드는 각각 32자 이내로 최대 10개까지 입력할 수 있습니다.'
  }
  return ''
}

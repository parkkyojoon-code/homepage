import { isRegularProductId, operon, operonId, type PublicOffer, type RegularProductSummary } from '../../lib/regular/public'

export function regularCards(products: RegularProductSummary[]) {
  return products.filter(product => product.published === true && isRegularProductId(product.productId))
    .map(({productId, details, onlineTuition, offlineTuition, textbookFee}) => {
      const firstMonthPrices = { online: onlineTuition + textbookFee, offline: offlineTuition + textbookFee }
      const price = Math.min(firstMonthPrices.online, firstMonthPrices.offline)
      return {
        id: productId, type: 'premium' as const, category: operon.category, title: details.name, instructor: '박교준',
        description: details.description, thumbnail: details.image, price, originalPrice: price, firstMonthPrices,
        duration: details.duration || '정규반', level: '정규반' as const, students: 0, rating: 0, features: details.keywords,
        badge: productId === operonId ? operon.badge : undefined, popular: productId === operonId,
      }
    })
}

export function regularEndpoint(productId: string, preview: boolean) {
  if (!isRegularProductId(productId)) throw Error('INVALID_REGULAR_PRODUCT')
  const query = new URLSearchParams()
  if (productId !== operonId) query.set('productId', productId)
  if (preview) query.set('preview', '1')
  return '/api/regular/operon' + (query.size ? '?' + query.toString() : '')
}

// Only the original Operon response may omit its product identity and display fields.
export function matchesOffer(offer: PublicOffer | undefined, productId: string, preview: boolean): offer is PublicOffer {
  return !!offer && offer.preview === preview && (offer.productId ?? operonId) === productId &&
    (productId === operonId || !!offer.details)
}

export function courseLink(stage: 'detail' | 'apply', offer: PublicOffer, classId: string) {
  const query = new URLSearchParams({ version: offer.version })
  if (offer.preview) query.set('preview', '1')
  if (classId) query.set('section', classId)
  return (stage === 'detail' ? '/classes/' : '/apply/') + (offer.productId ?? operonId) + '?' + query.toString()
}

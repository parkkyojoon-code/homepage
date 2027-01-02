import { isRegularProductId } from './public'

// Only the two retired Operon identifiers. Leave textbook forms and Process 2 alone.
export function blockedLegacyCourse(id: unknown) {
  return isRegularProductId(id) || (process.env.REGULAR27_PUBLIC_ENABLED === 'true' &&
    (id === 'operon' || id === '12course'))
}

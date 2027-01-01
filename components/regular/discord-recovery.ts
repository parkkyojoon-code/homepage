export type RecoveryReason = 'missing' | 'link' | 'unlinked' | 'resume-failed' | 'resume-cancelled'

type Entry =
  | { action: 'open'; token: string }
  | { action: 'status'; notice: string }
  | { action: 'recover'; reason: RecoveryReason }

// A failed link or fresh identity check must never fall back to another tab's student.
export function discordEntry(hash: string, search: string): Entry {
  const query = new URLSearchParams(search)
  if (query.has('link') || query.getAll('auth').length > 1) return { action: 'recover', reason: 'link' }
  const auth = query.get('auth')
  if (hash) {
    const match = /^#link=([A-Za-z0-9_-]{43})$/.exec(hash)
    return match && auth === null ? { action: 'open', token: match[1] } : { action: 'recover', reason: 'link' }
  }
  if (auth === 'unlinked' || auth === 'resume-failed' || auth === 'resume-cancelled') {
    return { action: 'recover', reason: auth }
  }
  const notice = auth === 'cancelled' ? '로그인을 취소했습니다. 본인 계정으로 다시 로그인해 주세요.'
    : auth === 'failed' ? '로그인을 마치지 못했습니다. 디스코드 계정을 다시 확인해 주세요.' : ''
  return { action: 'status', notice }
}

export const reissueWaitMs = 5 * 60 * 1000

// The server remains authoritative for matching, eligibility and resend limits.
// Do not render an API error body, repeat an uncertain send, or store student input.
export async function requestStudentLink(rawName: string, phone: string, signal: AbortSignal) {
  const name = rawName.normalize('NFC').trim().replace(/\s+/gu, ' ')
  const studentPhone = phone.replace(/[ -]/g, '')
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(rawName) || !/\p{L}/u.test(name) || name.length > 80) return 'name'
  if (phone.length > 40 || !/^010\d{8}$/.test(studentPhone)) return 'phone'
  try {
    const result = await fetch('/api/regular/discord/reissue', {
      method: 'POST', cache: 'no-store', redirect: 'error', signal,
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, studentPhone }),
    })
    if (result.status === 429) return 'limited'
    if (result.status === 404) return 'disabled'
    if (result.ok && (await result.json())?.ok === true) return 'submitted'
  } catch {
    // The provider may already have received the request.
  }
  return 'uncertain'
}

import { z } from 'zod'
import { classLabel, OperonError } from './operon'
import type { RegularOffer } from './policy'
import type { OperonRoomCheck } from './public'
import { isExtraProductId } from './public'

// Only the Discord worker holds the bot credentials and reads the live guild.
// The worker fetches the saved offer independently. Never send the form or student data.
const endpoint = 'http://regular27-discord.railway.internal:8791/operon/readiness'
const responseSchema = z.strictObject({
  revision: z.uuidv4(),
  classes: z.array(z.strictObject({
    classId: z.string().min(1).max(100),
    remaining: z.number().int().min(0).max(500).nullable(),
  })).min(1).max(41),
})
const unavailable = () => new OperonError(
  '디스코드 연결을 확인할 수 없어 공개를 보류했습니다. 잠시 후 다시 점검해 주세요.', 503)
export const changedDraft = () => new OperonError(
  '저장된 수업 설정이 달라졌습니다. 최신 설정을 불러와 다시 점검해 주세요.', 409)

export async function requestRoomCheck(revision: string, fetcher: typeof fetch = fetch, productId?:string): Promise<unknown> {
  if (!z.uuidv4().safeParse(revision).success) throw changedDraft()
  const response = await fetcher(endpoint, {
    method: 'GET', headers: { 'X-Operon-Revision': revision,
      ...(isExtraProductId(productId) && {'X-Regular-Product':productId}) },
    redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(12000),
  })
  if (response.status === 409) throw changedDraft()
  if (response.status !== 200) throw unavailable()
  return response.json()
}

export async function checkOperonRooms(
  revision: string | null, offer: RegularOffer, check: (revision: string) => Promise<unknown>,
): Promise<OperonRoomCheck[]> {
  if (!revision) throw changedDraft()
  let raw: unknown
  try {
    raw = await check(revision)
  } catch (error) {
    if (error instanceof OperonError && error.status === 409) throw changedDraft()
    throw unavailable()
  }
  const result = responseSchema.safeParse(raw)
  if (!result.success) throw unavailable()
  const { revision: checked, classes } = result.data
  if (checked !== revision) throw changedDraft()
  const sections = offer.sections.filter(s => s.enabled)
  const rooms = new Map(classes.map(row => [row.classId, row.remaining]))
  if (rooms.size !== classes.length || rooms.size !== sections.length) throw unavailable()
  return sections.map(section => {
    const remaining = rooms.get(section.classId)
    if (remaining === undefined) throw unavailable()
    return { label: classLabel(section), remaining }
  })
}

export function requireOperonRooms(rows: OperonRoomCheck[]) {
  const missing = rows.find(r => r.remaining === null)
  if (missing) throw new OperonError(
    '‘' + missing.label + '’ 반의 디스코드 연결이 없습니다. 캠퍼스 이름과 공지 역할·개인관리방 설정을 확인해 주세요.', 409)
  const full = rows.find(r => r.remaining === 0)
  if (full) throw new OperonError(
    '‘' + full.label + '’ 반에 개인관리방을 만들 자리가 없습니다. 해당 캠퍼스와 서버의 여유 공간을 확인해 주세요.', 409)
}

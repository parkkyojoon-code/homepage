import assert from 'node:assert/strict'
import test from 'node:test'
import { discordEntry, reissueWaitMs, requestStudentLink } from '../.regular-build/components/regular/discord-recovery.js'

test('일반 재방문은 세션 조회만 하고 문자 발급이나 계정 확인을 자동으로 시작하지 않는다', () => {
  assert.deepEqual(discordEntry('', ''), { action: 'status', notice: '' })
  for (const auth of ['failed', 'cancelled']) {
    const entry = discordEntry('', '?auth=' + auth)
    assert.equal(entry.action, 'status')
    assert.ok(entry.notice)
  }
  const token = 'A'.repeat(43)
  assert.deepEqual(discordEntry('#link=' + token, ''), { action: 'open', token })
})

test('잘못된 문자 링크와 이어하기 로그인 실패 시 다른 탭의 기존 계정을 자동으로 열지 않는다', () => {
  for (const auth of ['resume-cancelled', 'resume-failed', 'unlinked']) {
    assert.deepEqual(discordEntry('', '?auth=' + auth), { action: 'recover', reason: auth })
  }
  for (const hash of ['#link=', '#other', '#link=' + 'a'.repeat(42), '#link=' + 'a'.repeat(44)]) {
    assert.deepEqual(discordEntry(hash, ''), { action: 'recover', reason: 'link' })
  }
  assert.deepEqual(discordEntry('#link=' + 'a'.repeat(43), '?auth=failed'), { action: 'recover', reason: 'link' })
  assert.deepEqual(discordEntry('', '?link=bad'), { action: 'recover', reason: 'link' })
  assert.deepEqual(discordEntry('', '?auth=failed&auth=unlinked'), { action: 'recover', reason: 'link' })
})

test('재발급 요청은 학원 서버에 학생 이름과 본인 번호만 POST로 전송한다', async t => {
  const signal = new AbortController().signal
  const mock = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }))
  assert.equal(await requestStudentLink('  검수   학생 '.normalize('NFD'), '010-0000 0000', signal), 'submitted')
  assert.equal(mock.mock.callCount(), 1)
  const [url, init] = mock.mock.calls[0].arguments
  assert.equal(url, '/api/regular/discord/reissue')
  assert.equal(init.method, 'POST')
  assert.equal(init.cache, 'no-store')
  assert.equal(init.redirect, 'error')
  assert.equal(init.signal, signal)
  assert.deepEqual(JSON.parse(init.body), { name: '검수 학생', studentPhone: '01000000000' })
  assert.equal(reissueWaitMs, 300000)
})

test('이름과 번호 형식 오류는 서버에 전송하지 않는다', async t => {
  const mock = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }))
  for (const name of ['', '   ', '1234', '검수\n학생', '검수\u200b학생', '가'.repeat(81)]) {
    assert.equal(await requestStudentLink(name, '01000000000'), 'name')
  }
  for (const phone of ['', '010-0000', '01100000000', '0100000000x', '01000000000\n']) {
    assert.equal(await requestStudentLink('검수', phone), 'phone')
  }
  assert.equal(mock.mock.callCount(), 0)
})

test('실패 응답의 정보는 화면에 노출하지 않고 결과가 불분명할 때 재발송하지 않는다', async t => {
  const mock = t.mock.method(globalThis, 'fetch', async () => { throw Error('network') })
  mock.mock.mockImplementationOnce(async () => Response.json({ error: 'private' }, { status: 429 }), 0)
  mock.mock.mockImplementationOnce(async () => Response.json({ error: 'private' }, { status: 404 }), 1)
  mock.mock.mockImplementationOnce(async () => Response.json({ error: 'private' }, { status: 502 }), 2)
  mock.mock.mockImplementationOnce(async () => Response.json({ ok: false }), 3)
  for (const result of ['limited', 'disabled', 'uncertain', 'uncertain', 'uncertain']) {
    assert.equal(await requestStudentLink('검수', '01000000000'), result)
  }
  assert.equal(mock.mock.callCount(), 5)
})

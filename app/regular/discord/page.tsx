import type { Metadata } from 'next'
import DiscordConnect from '@/components/regular/DiscordConnect'
import { configured, discordWebPorts } from '@/lib/regular/discord-http'

export const dynamic = 'force-dynamic'

export const metadata: Metadata = {
  title: '디스코드 개인관리방 | 박교준 수리논술',
  description: '2027학년도 정규반 학생 본인 전용 디스코드 연결 페이지입니다.',
  robots: { index: false, follow: false },
  referrer: 'same-origin',
}

export default function DiscordPage() {
  const ports = discordWebPorts()
  const recoveryEnabled = configured(ports) && ports.recovery
  return <>
    <style>{`
      body:has([data-regular-discord]) > :is(header, footer) { display: none; }
      body > div:has(> [data-regular-discord]) { padding-top: 0 !important; }
    `}</style>
    <DiscordConnect loginOnly={ports.loginOnly} recoveryEnabled={recoveryEnabled} reissueEnabled={recoveryEnabled && ports.reissue} />
  </>
}

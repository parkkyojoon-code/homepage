import type { DiscordView } from './discord-contract'

type Options = { intervalMs: number | null; maxPolls?: number }

// Return to the page after opening a form or Discord in a separate tab.
// Reading status is independent from submitting, confirming, and requesting an invite.
export function watchVisibleStatus(read: () => void, { intervalMs, maxPolls }: Options) {
  let timer: number | undefined
  let polls = 0
  let lastReturn = -Infinity

  function stop() {
    window.clearInterval(timer)
    timer = undefined
  }

  function start() {
    if (intervalMs === null || document.hidden || timer !== undefined) return
    polls = 0
    timer = window.setInterval(() => {
      if (document.hidden) return stop()
      if (maxPolls !== undefined && ++polls >= maxPolls) stop()
      read()
    }, intervalMs)
  }

  function resume() {
    if (document.hidden) return stop()
    start()
    // A single tab switch often produces both visibilitychange and focus.
    const now = performance.now()
    if (now - lastReturn < 1000) return
    lastReturn = now
    read()
  }

  document.addEventListener('visibilitychange', resume)
  window.addEventListener('focus', resume)
  start()
  return () => {
    stop()
    document.removeEventListener('visibilitychange', resume)
    window.removeEventListener('focus', resume)
  }
}

export function studentPollMs(view: DiscordView): number | null {
  if (view.status === 'checking' || view.status === 'creating') return 6000
  if (view.status === 'invite' || view.status === 'rules') return 15000
  const { card, lms } = view
  if (lms === 'pending' || lms === 'running' || card?.status === 'waiting' || card?.status === 'missing' ||
      (card?.status === 'submitted' && (card.shipping === 'pending' || card.shipping === 'incomplete'))) return 30000
  return null
}

import type { Settings } from './types'

/** 一天里的第几分钟 ⇄ “23:05” */
export const clock = (minutes: number): string => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
export function parseClock(text: string): number | null {
  const m = /^\s*(\d{1,2})\s*[:：]\s*(\d{1,2})\s*$|^\s*(\d{1,2})(\d{2})\s*$/.exec(text)
  if (!m) return null
  const [h, min] = [Number(m[1] ?? m[3]), Number(m[2] ?? m[4])]
  return h < 24 && min < 60 ? h * 60 + min : null
}

/** 接下来最近的一个这个时刻：今天还没到就是今天，否则是明天 */
export function nextTime(minutes: number, now = new Date()): number {
  const at = (day: number): number => new Date(now.getFullYear(), now.getMonth(), now.getDate() + day, Math.floor(minutes / 60), minutes % 60).getTime()
  return at(0) > now.getTime() ? at(0) : at(1)
}

/** 当前生效的限速。时段可以跨过零点；起止相同时视为全天 */
export function limitNow(s: Pick<Settings, 'speedLimit' | 'limitWhen' | 'limitFrom' | 'limitTo'>, now = new Date()): number {
  if (s.limitWhen === 'always') return s.speedLimit
  const m = now.getHours() * 60 + now.getMinutes()
  const inside = s.limitFrom < s.limitTo ? m >= s.limitFrom && m < s.limitTo : m >= s.limitFrom || m < s.limitTo
  return inside ? s.speedLimit : 0
}

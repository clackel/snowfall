import { setTimeout as sleep } from 'node:timers/promises'

/** 所有任务共用的限速器，0 表示不限速。 */
export class RateLimiter {
  private next = 0
  constructor(private rate = 0) {}

  get enabled(): boolean {
    return this.rate > 0
  }
  setRate(bytesPerSecond: number): void {
    this.rate = Math.max(0, bytesPerSecond)
    this.next = 0
  }
  async take(bytes: number, signal?: AbortSignal): Promise<void> {
    if (!this.rate) return
    const now = performance.now()
    this.next = Math.max(this.next, now) + (bytes / this.rate) * 1000
    const wait = this.next - now
    if (wait > 2) await sleep(wait, undefined, { signal })
  }
}

/** 最近几秒的平均速度 */
export class SpeedMeter {
  private samples: [number, number][] = []
  private total = 0
  constructor(private windowMs = 3000) {}

  add(bytes: number): void {
    this.total += bytes
    const now = performance.now()
    const last = this.samples.at(-1)
    if (!last || now - last[0] >= 100) this.samples.push([now, this.total])
    while (this.samples.length > 2 && now - this.samples[0][0] > this.windowMs) this.samples.shift()
  }
  get(): number {
    const now = performance.now()
    while (this.samples.length > 1 && now - this.samples[0][0] > this.windowMs) this.samples.shift()
    const first = this.samples[0]
    if (!first) return 0
    const span = now - first[0]
    return span < 200 ? 0 : ((this.total - first[1]) / span) * 1000
  }
}

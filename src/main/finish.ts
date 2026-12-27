import type { FinishAction, PopupState } from '@shared/types'

export const COUNTDOWN = 60_000

export interface FinishDeps {
  /** 显示倒计时窗口；用户关掉它时调用 closed。返回的函数用来由程序关闭 */
  show(finish: NonNullable<PopupState['finish']>, closed: () => void): () => void
  run(action: Exclude<FinishAction, 'none'>): void
  changed(): void
}

/** 全部任务完成后睡眠、关机或退出。只对这一次有效，执行或取消后恢复为不操作，避免以后意外关机 */
export class Finisher {
  action: FinishAction = 'none'
  private failed = 0
  private countdown: { timer: NodeJS.Timeout; hide: () => void } | null = null

  constructor(private d: FinishDeps, private delay = COUNTDOWN) {}

  set(action: FinishAction): void {
    this.interrupt()
    this.failed = 0
    this.action = action
    this.d.changed()
  }
  failure(): void {
    this.failed++
  }
  /** 任务都完成了，开始倒计时 */
  idle(): void {
    const { action } = this
    if (action === 'none' || this.countdown) return
    const timer = setTimeout(() => this.now(), this.delay)
    const hide = this.d.show({ action, at: Date.now() + this.delay, failed: this.failed }, () => {
      if (this.countdown?.timer === timer) this.set('none') // 关掉窗口就是取消
    })
    this.countdown = { timer, hide }
  }
  /** 倒计时期间又有了新任务：等它们也完成再说 */
  interrupt(): void {
    const c = this.countdown
    if (!c) return
    this.countdown = null
    clearTimeout(c.timer)
    c.hide()
  }
  now(): void {
    const { action } = this
    if (action === 'none' || !this.countdown) return
    this.set('none')
    this.d.run(action)
  }
}

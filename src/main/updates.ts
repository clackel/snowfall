import { Connector } from './engine/connector'
import type { Router } from './engine/proxy'
import { compareVersions } from './tools'

const RELEASES = 'https://github.com/clackel/snowfall/releases'
const HOUR = 3600_000

interface Options {
  current: string
  router: Router
  /** 每次查到有新版本时调用 */
  found: (version: string) => void
  releases?: string
}

/** 检查 Snowfall 有没有新版本。只看发布页指向哪个版本，不下载任何内容 */
export class Updates {
  /** 比当前更新的版本，没有则为 null */
  latest: string | null = null
  private checkedAt = 0
  private timers: NodeJS.Timeout[] = []

  constructor(private o: Options) {}

  /** 新版本的下载页面 */
  get page(): string {
    return `${this.releases}/${this.latest ? `tag/v${this.latest}` : 'latest'}`
  }
  private get releases(): string {
    return this.o.releases ?? RELEASES
  }

  async check(): Promise<string | null> {
    const connector = new Connector(this.o.router)
    try {
      // latest 会跳转到最新正式版的页面，网址里就有版本号，不必打开那个页面，也不受 GitHub 接口的次数限制
      const { res } = await connector.open({ url: `${this.releases}/latest`, headers: { 'User-Agent': 'snowfall' }, follow: false })
      res.destroy()
      const { statusCode = 0, headers } = res
      if (statusCode < 300 || statusCode > 399) throw new Error(`无法访问更新服务器（HTTP ${statusCode}），请稍后重试。`)
      const version = /\/tag\/v(\d+\.\d+\.\d+)$/.exec(headers.location ?? '')?.[1]
      if (!version) throw new Error('更新服务器返回的版本信息无效，请稍后重试。')
      this.checkedAt = Date.now()
      this.latest = compareVersions(version, this.o.current) > 0 ? version : null
    } finally {
      connector.destroy()
    }
    if (this.latest) this.o.found(this.latest)
    return this.latest
  }

  /** 启动后和之后每天检查一次。查不到就过一小时再试，不打扰用户 */
  schedule(enabled: () => boolean, delay = 15_000, every = HOUR): void {
    const tick = (): void => {
      if (enabled() && Date.now() - this.checkedAt >= 24 * HOUR) this.check().catch(() => {})
    }
    this.timers = [setTimeout(tick, delay), setInterval(tick, every)]
  }
  stop(): void {
    this.timers.forEach(clearTimeout)
  }
}

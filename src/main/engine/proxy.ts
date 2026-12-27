import { connect as connectTcp } from 'node:net'
import { connect as connectTls } from 'node:tls'
import type { Settings } from '@shared/types'

/** 依次尝试的线路：null 是直连，其余是 http://… / socks5h://… 形式的代理地址 */
export type Route = (string | null)[]

export interface Router {
  route(url: string): Promise<Route>
  /** 某条线路连通了 / 没连通，用来记住这个网站该怎么走 */
  settled?(url: string, proxy: string | null): void
  failed?(url: string, proxy: string | null): void
}
export type ProxySettings = Pick<Settings, 'proxyMode' | 'proxyWhen' | 'proxyUrl' | 'proxySites' | 'directSites'>

/** 视频解析组件整个过程只能用一条线路，所以要提前选好 */
export interface PickedRoute {
  proxy: string | null
  /** 直连解析失败时可以改用的代理 */
  backup: string | null
  /** 用户点名要走代理的网站：视频文件即使在别的域名上，也跟着走代理 */
  listed: boolean
}

/** 直连多久没连上就改走代理 */
export const DIRECT_TIMEOUT = 4000
const REMEMBER_MS = 30 * 60_000

export class ProxyRouter implements Router {
  private known = new Map<string, { direct: boolean; at: number }>()

  constructor(
    private settings: () => ProxySettings,
    /** 查系统代理，没有则返回 null */
    private system: (url: string) => Promise<string | null>,
    private isLocal: (host: string) => boolean = isLocalHost
  ) {}

  private async plan(url: string): Promise<{ proxy: string | null; use: 'direct' | 'proxy' | 'either'; listed: boolean }> {
    const s = this.settings()
    const direct = { proxy: null, use: 'direct', listed: false } as const
    if (s.proxyMode === 'none') return direct
    const { hostname } = new URL(url)
    if (s.proxyWhen !== 'listed' && matchesSite(hostname, s.directSites)) return direct
    const listed = s.proxyWhen !== 'always' && matchesSite(hostname, s.proxySites)
    if (!listed && (s.proxyWhen === 'listed' || this.isLocal(hostname))) return direct
    const proxy = s.proxyMode === 'custom' ? s.proxyUrl || null : await this.system(url)
    if (!proxy) return direct
    return { proxy, use: listed || s.proxyWhen === 'always' ? 'proxy' : 'either', listed }
  }
  private recall(url: string): boolean | null {
    const k = this.known.get(new URL(url).host)
    return k && Date.now() - k.at < REMEMBER_MS ? k.direct : null
  }

  async route(url: string): Promise<Route> {
    const { proxy, use } = await this.plan(url)
    if (use === 'direct') return [null]
    if (use === 'proxy') return [proxy]
    // 直连成功过的网站只走直连：之后的断线多半是服务器限制连接数，不该因此消耗代理流量
    const direct = this.recall(url)
    return direct === null ? [null, proxy] : [direct ? null : proxy]
  }

  async pick(url: string): Promise<PickedRoute> {
    const { proxy, use, listed } = await this.plan(url)
    if (use !== 'either') return { proxy: use === 'proxy' ? proxy : null, backup: null, listed }
    let direct = this.recall(url)
    if (direct === null) {
      direct = await reachable(url)
      this.settled(url, direct ? null : proxy)
    }
    return direct ? { proxy: null, backup: proxy, listed } : { proxy, backup: null, listed }
  }

  settled(url: string, proxy: string | null): void {
    this.known.set(new URL(url).host, { direct: proxy === null, at: Date.now() })
  }
  failed(url: string, proxy: string | null): void {
    // 代理也不通时重新从直连试起
    if (proxy !== null) this.known.delete(new URL(url).host)
  }
  forget(): void {
    this.known.clear()
  }
}

/** 只建立连接，不发请求 */
function reachable(url: string): Promise<boolean> {
  const { protocol, hostname, port } = new URL(url)
  const secure = protocol === 'https:'
  const host = hostname.replace(/^\[|\]$/g, '')
  const at = { host, port: Number(port) || (secure ? 443 : 80) }
  return new Promise((resolve) => {
    const socket = secure ? connectTls({ ...at, servername: /^[\d.]+$|:/.test(host) ? undefined : host }) : connectTcp(at)
    const done = (ok: boolean): void => {
      clearTimeout(timer)
      socket.destroy()
      resolve(ok)
    }
    const timer = setTimeout(() => done(false), DIRECT_TIMEOUT)
    socket.once(secure ? 'secureConnect' : 'connect', () => done(true))
    socket.on('error', () => done(false))
  })
}

/** 名单用逗号、分号、空格或换行隔开；写 example.com 就包含它的所有子域名，也可以用 * */
export function matchesSite(host: string, list: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '')
  return list.toLowerCase().split(/[\s,;，；、]+/).some((entry) => {
    // 允许直接粘贴网址
    const site = entry.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/[/?#].*$/, '').replace(/^\*?\./, '').replace(/:\d+$/, '')
    if (!site) return false
    if (!site.includes('*')) return h === site || h.endsWith('.' + site)
    return new RegExp('^' + site.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$').test(h)
  })
}

/** 本机和局域网地址，代理服务器一般够不着 */
export function isLocalHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '')
  return (
    /^(localhost|.*\.(localhost|local|lan))$/i.test(h) || /^(127|10)\.|^192\.168\.|^169\.254\.|^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
    /^(::1$|f[cd][0-9a-f]{2}:|fe80:)/i.test(h) || !/[.:]/.test(h)
  )
}

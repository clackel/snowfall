import http from 'node:http'
import https from 'node:https'
import { HttpProxyAgent } from 'http-proxy-agent'
import { HttpsProxyAgent } from 'https-proxy-agent'
import { SocksProxyAgent } from 'socks-proxy-agent'
import { type Cookie, cookieHeader, storeSetCookie } from './cookies'
import { FatalError, RouteError } from './errors'
import { DIRECT_TIMEOUT, type Router } from './proxy'

export interface OpenRequest {
  url: string
  headers?: Record<string, string>
  cookies?: Cookie[]
  signal?: AbortSignal
  /** 不跟随跳转，直接返回跳转本身 */
  follow?: false
}
export interface Opened {
  res: http.IncomingMessage
  url: string
}

const HEADER_TIMEOUT = 20_000
const MAX_REDIRECTS = 10

/** HTTP 头按 latin1 解析，跳转地址里的中文需要还原。 */
const fixEncoding = (s: string): string => (/[\x80-\xff]/.test(s) ? Buffer.from(s, 'latin1').toString('utf8') : s)

/**
 * 负责建立连接：代理、跳转、Cookie、连接复用。
 * 固定走 HTTP/1.1：每个分段独占一条 TCP 连接，多线程才有意义（HTTP/2 会合并成一条）。
 */
export class Connector {
  private agents = new Map<string, http.Agent>()
  /** 最近一次连通用的是代理 */
  proxied = false

  constructor(private router: Router = { route: async () => [null] }) {}

  private agentFor(url: URL, proxy: string | null): http.Agent {
    const secure = url.protocol === 'https:'
    const key = `${secure}|${proxy ?? ''}`
    let agent = this.agents.get(key)
    if (!agent) {
      const opts = { keepAlive: true, maxSockets: Infinity }
      if (!proxy) agent = secure ? new https.Agent(opts) : new http.Agent(opts)
      else if (/^socks/.test(proxy)) agent = new SocksProxyAgent(proxy, opts) as unknown as http.Agent
      else agent = (secure ? new HttpsProxyAgent(proxy, opts) : new HttpProxyAgent(proxy, opts)) as unknown as http.Agent
      this.agents.set(key, agent)
    }
    return agent
  }

  async open(req: OpenRequest): Promise<Opened> {
    const jar = [...(req.cookies ?? [])]
    const headers: Record<string, string> = { Accept: '*/*', 'Accept-Encoding': 'identity', ...req.headers }
    let url = new URL(req.url)
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new FatalError(`不支持该类型的链接（${url.protocol}），仅支持 HTTP 和 HTTPS。`)
      const res = await this.request(url, headers, jar, req.signal)
      storeSetCookie(jar, res.headers['set-cookie'], url)
      const status = res.statusCode ?? 0
      if (req.follow === false || ![301, 302, 303, 307, 308].includes(status) || !res.headers.location) return { res, url: url.href }
      res.destroy()
      const next = new URL(fixEncoding(res.headers.location), url)
      if (next.host !== url.host) {
        for (const k of Object.keys(headers)) if (/^(authorization|cookie)$/i.test(k)) delete headers[k]
      }
      url = next
    }
    throw new FatalError('链接重定向次数过多，无法继续下载。')
  }

  private async request(url: URL, base: Record<string, string>, jar: Cookie[], signal?: AbortSignal): Promise<http.IncomingMessage> {
    const route = await this.router.route(url.href)
    const errors: unknown[] = []
    for (const [i, proxy] of route.entries()) {
      signal?.throwIfAborted()
      try {
        const res = await this.send(url, base, jar, proxy, i < route.length - 1, signal)
        this.proxied = proxy !== null
        // 代理自己连不上目标时也会回 502/503/504，这种不算走通
        if (!proxy || ![502, 503, 504].includes(res.statusCode ?? 0)) this.router.settled?.(url.href, proxy)
        return res
      } catch (e) {
        if (signal?.aborted) throw e
        this.router.failed?.(url.href, proxy)
        errors.push(e)
      }
    }
    throw errors.length > 1 ? new RouteError(errors[0], errors[1]) : errors[0]
  }

  private async send(
    url: URL, base: Record<string, string>, jar: Cookie[], proxy: string | null, hasNext: boolean, signal?: AbortSignal
  ): Promise<http.IncomingMessage> {
    const headers = { ...base }
    const cookie = cookieHeader(jar, url)
    if (cookie) headers.Cookie = cookie
    const target = new URL(url)
    if (url.username && !headers.Authorization) {
      const cred = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`
      headers.Authorization = 'Basic ' + Buffer.from(cred).toString('base64')
    }
    target.username = target.password = ''
    return new Promise((resolve, reject) => {
      const lib = url.protocol === 'https:' ? https : http
      const req = lib.request(target, { headers, agent: this.agentFor(url, proxy), signal })
      const timer = setTimeout(
        () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })),
        HEADER_TIMEOUT
      )
      // 还有别的线路可走时，不必在连不上的这条上等太久
      if (hasNext) {
        req.on('socket', (s) => {
          if (req.reusedSocket || (!s.connecting && lib === http)) return
          const quick = setTimeout(() => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), DIRECT_TIMEOUT)
          for (const event of [lib === https ? 'secureConnect' : 'connect', 'close']) s.once(event, () => clearTimeout(quick))
        })
      }
      req.on('response', (res) => {
        clearTimeout(timer)
        res.on('error', () => {}) // 读取方会收到同一个错误，这里只防止未监听时崩溃
        resolve(res)
      })
      req.on('error', (e) => {
        clearTimeout(timer)
        reject(e)
      })
      req.end()
    })
  }

  destroy(): void {
    for (const a of this.agents.values()) a.destroy()
    this.agents.clear()
  }
}

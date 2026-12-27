import http from 'node:http'
import type { Cookie } from './engine/cookies'
import { cleanMagnet } from '@shared/magnet'
import { isVideoPage } from '@shared/names'
import { BRIDGE_PORTS, EXTENSION_IDS } from '@shared/bridge'

export interface TakeoverRequest {
  url: string
  filename?: string
  mime?: string
  size?: number
  referrer?: string
  userAgent?: string
  cookies?: Cookie[]
}
export interface PageRequest {
  url: string
  referrer?: string
  /** 从网页中发现的媒体才有：所在网页的标题 */
  title?: string
  userAgent?: string
  cookies?: Cookie[]
}
export interface BridgeHandlers {
  version: string
  takeoverEnabled(): boolean
  seen(): void
  takeover(r: TakeoverRequest): Promise<{ accepted: boolean; reason?: string }>
  page(r: PageRequest): Promise<void>
}

const MAX_BODY = 1 << 20

/**
 * 给浏览器扩展用的本机接口。
 * 只监听 127.0.0.1，并且只认自家扩展的 Origin —— 浏览器不允许网页伪造这个头，
 * 所以普通网站无法借它往电脑里塞下载任务。
 */
export async function startBridge(h: BridgeHandlers, ports = BRIDGE_PORTS): Promise<{ port: number; close(): void } | null> {
  const allowed = new Set(EXTENSION_IDS.map((id) => `chrome-extension://${id}`))
  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin ?? ''
    const port = (server.address() as { port: number }).port
    const reply = (status: number, body: unknown): void => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...(allowed.has(origin) ? { 'Access-Control-Allow-Origin': origin } : {}) })
      res.end(JSON.stringify(body))
    }
    if (!allowed.has(origin) || req.headers.host !== `127.0.0.1:${port}`) return reply(403, { error: 'forbidden' })
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'content-type', 'Access-Control-Allow-Private-Network': 'true' })
      return void res.end()
    }
    if (req.method !== 'POST') return reply(405, { error: 'method' })
    try {
      const body = (await readJson(req)) as Record<string, unknown>
      h.seen()
      if (req.url === '/ping') return reply(200, { app: 'snowfall', version: h.version, takeover: h.takeoverEnabled(), video: isVideoPage(httpUrl(body.page) ?? '') })
      const url = httpUrl(body.url) ?? (req.url === '/page' ? magnet(body.url) : undefined)
      if (!url) return reply(400, { error: 'url' })
      const cookies = readCookies(body.cookies)
      if (req.url === '/download') {
        if (!h.takeoverEnabled()) return reply(200, { accepted: false, reason: 'disabled' })
        return reply(200, await h.takeover({
          url, cookies,
          filename: text(body.filename), mime: text(body.mime), referrer: httpUrl(body.referrer), userAgent: text(body.userAgent),
          size: typeof body.size === 'number' ? body.size : undefined
        }))
      }
      if (req.url === '/page') {
        await h.page({ url, cookies, referrer: httpUrl(body.referrer), title: text(body.title)?.slice(0, 300), userAgent: text(body.userAgent) })
        return reply(200, { accepted: true })
      }
      reply(404, { error: 'not found' })
    } catch (e) {
      reply(400, { error: (e as Error).message })
    }
  })
  for (const port of ports) {
    const ok = await new Promise<boolean>((r) => {
      server.once('error', () => r(false))
      server.listen(port, '127.0.0.1', () => {
        server.removeAllListeners('error')
        r(true)
      })
    })
    if (ok) return { port: (server.address() as { port: number }).port, close: () => { server.closeAllConnections(); server.close() } }
  }
  return null
}

async function readJson(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const c of req as AsyncIterable<Buffer>) {
    if ((size += c.length) > MAX_BODY) throw new Error('too large')
    chunks.push(c)
  }
  return size ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
}
// 换行会破坏请求头，直接去掉控制字符
const text = (v: unknown): string | undefined =>
  // eslint-disable-next-line no-control-regex
  typeof v === 'string' && v ? v.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 4096) : undefined
function httpUrl(v: unknown): string | undefined {
  const s = typeof v === 'string' ? v : ''
  return s.length < 16384 && URL.canParse(s) && /^https?:$/.test(new URL(s).protocol) ? s : undefined
}
const magnet = (v: unknown): string | undefined => (typeof v === 'string' && v.length < 16384 ? cleanMagnet(v) : null) ?? undefined
function readCookies(v: unknown): Cookie[] {
  if (!Array.isArray(v)) return []
  return v.slice(0, 500).flatMap((c) => {
    const name = text(c?.name)
    const domain = text(c?.domain)
    if (!name || !domain) return []
    return [{
      name, domain, value: text(c.value) ?? '', path: text(c.path) ?? '/',
      secure: !!c.secure, hostOnly: !!c.hostOnly, httpOnly: !!c.httpOnly,
      expires: typeof c.expirationDate === 'number' ? c.expirationDate : undefined
    }]
  })
}

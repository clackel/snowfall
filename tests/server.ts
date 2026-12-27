import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { gzipSync } from 'node:zlib'
import { createHash, randomBytes } from 'node:crypto'

export interface ServerOptions {
  /** 每条连接的限速（字节/秒） */
  perConnection?: number
  maxConnections?: number
  /** Range 支持：yes / no / lie（bytes=0- 回 200 但其实支持） */
  range?: 'yes' | 'no' | 'lie'
  /** 每个响应发这么多字节就断开 */
  dropAfter?: number
  dropTimes?: number
  /** 第几个请求开始卡住不发数据 */
  stallRequest?: number
  noLength?: boolean
  gzip?: boolean
  /** 地址里带这段文字的链接已经过期：回 403，或者回 200 和一段报错 */
  expired?: { mark: string; as: 'forbidden' | 'json' }
  headers?: Record<string, string>
}

export class TestServer {
  data: Buffer
  requests: { url: string; range?: string; cookie?: string; status: number }[] = []
  peak = 0
  private live = 0
  private drops = 0
  private server: http.Server
  port = 0
  etag = '"v1"'
  constructor(size: number, public o: ServerOptions = {}) {
    this.data = randomBytes(size)
    this.server = http.createServer((q, s) => void this.handle(q, s))
  }
  async start(): Promise<this> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r))
    this.port = (this.server.address() as AddressInfo).port
    return this
  }
  stop(): void {
    this.server.closeAllConnections()
    this.server.close()
  }
  get url(): string {
    return `http://127.0.0.1:${this.port}/file.bin`
  }
  sha(): string {
    return createHash('sha256').update(this.data).digest('hex')
  }

  private async handle(q: http.IncomingMessage, s: http.ServerResponse): Promise<void> {
    const { o } = this
    const log = { url: q.url!, range: q.headers.range, cookie: q.headers.cookie, status: 200 }
    this.requests.push(log)
    const index = this.requests.length
    const end = (code: number, h: http.OutgoingHttpHeaders = {}): void => {
      log.status = code
      s.writeHead(code, h).end()
    }
    if (q.url === '/redirect') return end(302, { Location: '/file.bin', 'Set-Cookie': 'pass=ok; Path=/' })
    if (q.url === '/missing') return end(404)
    if (o.expired && q.url!.includes(o.expired.mark)) {
      if (o.expired.as === 'forbidden') return end(403)
      return void s.writeHead(200, { 'Content-Type': 'application/json' }).end('{"error":"expired"}')
    }
    if (o.maxConnections && this.live >= o.maxConnections) return end(503)
    this.live++
    this.peak = Math.max(this.peak, this.live)
    s.on('close', () => this.live--)

    if (o.gzip) {
      s.writeHead(200, { 'Content-Encoding': 'gzip', ...o.headers }).end(gzipSync(this.data))
      return
    }
    const m = /^bytes=(\d+)-(\d*)$/.exec(q.headers.range ?? '')
    let from = 0
    let to = this.data.length
    const h: http.OutgoingHttpHeaders = { ETag: this.etag, 'Last-Modified': this.etag, ...o.headers }
    const usable = m && o.range !== 'no' && !(o.range === 'lie' && m[1] === '0' && !m[2])
    if (o.range !== 'no') h['Accept-Ranges'] = 'bytes'
    if (usable) {
      from = Number(m[1])
      to = m[2] ? Math.min(to, Number(m[2]) + 1) : to
      if (from >= this.data.length) {
        this.live--
        s.removeAllListeners('close')
        return end(416, { 'Content-Range': `bytes */${this.data.length}` })
      }
      h['Content-Range'] = `bytes ${from}-${to - 1}/${this.data.length}`
      log.status = 206
    }
    if (!o.noLength) h['Content-Length'] = to - from
    s.writeHead(log.status, h)
    const step = 16 * 1024
    const t0 = performance.now()
    for (let p = from; p < to && !s.destroyed; p += step) {
      if (o.stallRequest === index && p > from) return
      if (o.dropAfter && p - from >= o.dropAfter && this.drops < (o.dropTimes ?? Infinity)) {
        this.drops++
        s.destroy()
        return
      }
      if (!s.write(this.data.subarray(p, Math.min(to, p + step)))) {
        await new Promise<void>((r) => {
          const go = (): void => {
            s.off('drain', go).off('close', go)
            r()
          }
          s.once('drain', go).once('close', go)
        })
      }
      if (o.perConnection) {
        const ahead = ((p + step - from) / o.perConnection) * 1000 - (performance.now() - t0)
        if (ahead > 5) await new Promise((r) => setTimeout(r, ahead))
      }
    }
    s.end()
  }
}

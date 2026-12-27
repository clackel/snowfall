import { type FileHandle, open, stat } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import type { IncomingMessage } from 'node:http'
import { pipeline } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'
import type { Connector, Opened } from './connector'
import type { Cookie } from './cookies'
import { ExpiredError, FatalError, HttpError, isCertError, isDiskError, RestartError, StoppedError } from './errors'
import { type RateLimiter, SpeedMeter } from './limiter'

const KB = 1024
const MB = 1024 * KB
const UNKNOWN_END = Number.MAX_SAFE_INTEGER
/** 每条连接至少分到这么多数据，小文件不会白白开一堆连接 */
const MIN_PER_CONNECTION = 1 * MB
/** 剩余不足两倍这个值就不再拆分 */
const MIN_SPLIT = 512 * KB
const FLUSH_SIZE = 1 * MB
const FLUSH_INTERVAL = 1000
const STALL_TIMEOUT = 20_000
const MAX_ATTEMPTS = 8
/** 本该是文件却给了这些类型，说明返回的是网页或接口的报错 */
const ERROR_PAGE = /html|^(application|text)\/(json|xml)\b/i

export interface ResumeState {
  total: number
  etag?: string
  lastModified?: string
  /** [起点, 终点(不含), 已写到] */
  segments: [number, number, number][]
}
export interface SegmentedOptions {
  url: string
  headers?: Record<string, string>
  cookies?: Cookie[]
  /** 写入的临时文件 */
  file: string
  connections: number
  /** 单次请求的最大字节数；个别视频站对大范围请求限速 */
  chunkSize?: number
  /** 之前探测到的类型；如果下载时变成网页，说明链接失效了 */
  mime?: string
  state?: ResumeState | null
  connector: Connector
  limiter?: RateLimiter
  onState?: (s: ResumeState) => void
}
export interface Snapshot {
  received: number
  total: number | null
  speed: number
  connections: number
  resumable: boolean
  segments: [number, number, number][]
}

interface Segment {
  start: number
  end: number
  pos: number
  owner: Worker | null
}
interface Worker {
  seg: Segment | null
  abort: AbortController | null
  /** 已收到（可能还没写盘）的位置 */
  recv: number
  streaming: boolean
  throttled: boolean
  lastActivity: number
  streamSince: number
  bytes: number
  reconnects: number
}

/**
 * 多连接分段下载。
 *
 * 1. 第一条连接既探测又下载，不浪费往返；
 * 2. 确认支持断点后把文件平均分给多条连接；
 * 3. 谁先下完，就把剩余最多的那一段对半拆走一半（动态分段），所有连接一直有活干；
 * 4. 明显拖后腿的连接会被换掉；服务器限制连接数时自动减少，不会报错。
 */
export class SegmentedDownload {
  private fh!: FileHandle
  private segs: Segment[] = []
  private workers = new Set<Worker>()
  private total: number | null = null
  private ranged = false
  private noRange = false
  private etag?: string
  private lastModified?: string
  private maxConnections: number
  private meter = new SpeedMeter()
  private stopper = new AbortController()
  private session = new AbortController()
  private fatal: unknown = null
  private lastSaved = -1
  private jobs: Promise<void>[] = []
  /** 跳转后的真实地址，后续分段直接用，省去重复跳转 */
  private direct?: string
  private typicalRate = 0
  private growAt = 0
  private growDelay = 10_000
  private saving: Promise<void> | null = null

  constructor(private o: SegmentedOptions) {
    this.maxConnections = Math.max(1, Math.min(64, Math.floor(o.connections)))
  }

  snapshot(): Snapshot {
    let received = 0
    const segments: [number, number, number][] = []
    for (const s of this.segs) {
      const pos = s.owner ? Math.max(s.pos, s.owner.recv) : s.pos
      received += pos - s.start
      segments.push([s.start, s.end, pos])
    }
    let connections = 0
    for (const w of this.workers) if (w.streaming) connections++
    return { received, total: this.total, speed: this.meter.get(), connections, resumable: this.ranged, segments }
  }

  async stop(): Promise<void> {
    this.stopper.abort(new StoppedError('stopped'))
    this.session.abort()
  }

  /** 完成时返回文件大小；被 stop() 时抛出 StoppedError。 */
  async run(): Promise<number> {
    await this.openFile()
    let ticks = 0
    const timer = setInterval(() => {
      this.watch()
      if (++ticks % 3 === 0) void this.save()
    }, 1000)
    try {
      let attempts = 0
      let restarts = 0
      while (!this.complete()) {
        const before = this.written()
        try {
          await this.runSession()
        } catch (e) {
          if (this.stopper.signal.aborted) throw new StoppedError('stopped')
          if (e instanceof RestartError && restarts++ < 2) {
            await this.reset()
            continue
          }
          if (this.written() > before) attempts = 0
          if (!this.retryable(e, attempts) || ++attempts > MAX_ATTEMPTS) throw e
          if (!this.ranged) await this.reset() // 不支持续传，只能从头来
          const wait = e instanceof HttpError && e.retryAfter ? e.retryAfter * 1000 : 500 * 2 ** attempts
          await sleep(Math.min(wait, 30_000), undefined, { signal: this.stopper.signal }).catch(() => {
            throw new StoppedError('stopped')
          })
        }
      }
      return this.total ?? this.written()
    } finally {
      clearInterval(timer)
      await this.saving
      if (!this.complete()) await this.save()
      await this.fh.close()
    }
  }

  // ── 文件与断点 ──────────────────────────────────────────────

  private async openFile(): Promise<void> {
    const st = this.o.state
    if (st?.segments.length && (await stat(this.o.file).catch(() => null))?.size === st.total) {
      this.fh = await open(this.o.file, 'r+')
      this.total = st.total
      this.etag = st.etag
      this.lastModified = st.lastModified
      this.ranged = true
      this.segs = st.segments.map(([start, end, pos]) => ({ start, end, pos, owner: null }))
    } else {
      this.fh = await open(this.o.file, 'w+')
      this.segs = [{ start: 0, end: UNKNOWN_END, pos: 0, owner: null }]
    }
  }

  private async reset(): Promise<void> {
    await this.fh.truncate(0)
    this.segs = [{ start: 0, end: UNKNOWN_END, pos: 0, owner: null }]
    this.total = null
    this.ranged = false
    this.etag = this.lastModified = undefined
  }

  private async allocate(total: number): Promise<void> {
    if (process.platform === 'win32') {
      // NTFS 上往文件末尾写数据会先把前面全部填零；标记成稀疏文件就不会
      await new Promise<void>((done) => execFile('fsutil', ['sparse', 'setflag', this.o.file], { windowsHide: true }, () => done()))
    }
    await this.fh.truncate(total)
  }

  private written(): number {
    return this.segs.reduce((n, s) => n + s.pos - s.start, 0)
  }
  private complete(): boolean {
    return this.total !== null && this.segs.every((s) => s.pos >= s.end)
  }

  private save(): Promise<void> {
    if (this.saving || !this.ranged || this.total === null || !this.o.onState) return this.saving ?? Promise.resolve()
    const done = this.written()
    if (done === this.lastSaved) return Promise.resolve()
    const state: ResumeState = {
      total: this.total,
      etag: this.etag,
      lastModified: this.lastModified,
      segments: this.segs.map((s) => [s.start, s.end, s.pos])
    }
    // 先让数据落盘再记录进度，断电后不会出现“记录了但没写进去”的空洞
    this.saving = this.fh
      .datasync()
      .then(() => {
        this.lastSaved = done
        this.o.onState?.(state)
      })
      .catch(() => {})
      .finally(() => (this.saving = null))
    return this.saving
  }

  // ── 会话：一次完整的“首连 + 多线程”过程 ─────────────────────

  private async runSession(): Promise<void> {
    this.session = new AbortController()
    this.fatal = null
    if (this.stopper.signal.aborted) throw new StoppedError('stopped')

    const first = this.segs.find((s) => s.pos < s.end)
    if (!first) return
    const opened = await this.openRange(first.pos, first.end, true)
    await this.interpret(opened, first)
    if (this.complete()) return void opened.res.destroy()

    const jobs = (this.jobs = [this.work(first, opened)])
    if (await this.canSplit(first)) {
      this.partition()
      const want = this.targetConnections()
      for (let i = 1; i < want && !this.session.signal.aborted; i++) {
        if (this.workers.size >= this.maxConnections) break
        jobs.push(this.work())
        // 稍微错开，避免瞬间的连接风暴触发服务器限流
        if (i >= 4) await sleep(30, undefined, { signal: this.session.signal }).catch(() => {})
      }
    }
    // 巡检可能会中途追加连接，所以逐个等，而不是 Promise.all
    for (let i = 0; i < jobs.length; i++) await jobs[i]
    if (this.stopper.signal.aborted) throw new StoppedError('stopped')
    if (this.fatal) throw this.fatal
    if (!this.complete()) throw Object.assign(new Error('连接被中断'), { code: 'ECONNRESET' })
  }

  /** 根据第一条响应判断文件大小、是否支持断点。 */
  private async interpret({ res }: Opened, seg: Segment): Promise<void> {
    const status = res.statusCode ?? 0
    const h = res.headers
    const etag = h.etag
    const lastModified = h['last-modified']
    if (this.o.mime && !ERROR_PAGE.test(this.o.mime) && ERROR_PAGE.test(h['content-type'] ?? '')) {
      res.destroy()
      throw new ExpiredError('链接已失效或需要登录，服务器未返回文件内容。请在浏览器中重新下载。')
    }
    if (status === 206) {
      const range = parseContentRange(h['content-range'])
      const known = this.total
      const changed =
        known !== null &&
        (range?.total !== known ||
          (!!this.etag && !!etag && this.etag !== etag && !!this.lastModified && this.lastModified !== lastModified))
      if (!range || range.start !== seg.pos || changed) {
        res.destroy()
        if (!range || range.start !== seg.pos) this.noRange = true
        throw new RestartError('服务器上的文件已更新，请重新下载。')
      }
      this.etag = etag
      this.lastModified = lastModified
      if (known === null && range.total !== null) {
        await this.allocate(range.total)
        this.total = range.total
        seg.end = range.total
      }
      this.ranged = this.total !== null
      return
    }
    // 200：服务器忽略了 Range
    if (seg.pos > 0) {
      res.destroy()
      this.noRange = true
      throw new RestartError('服务器不支持断点续传，请重新下载。')
    }
    this.ranged = false
    this.etag = etag
    this.lastModified = lastModified
    const encoded = !!h['content-encoding'] && h['content-encoding'] !== 'identity'
    const length = Number(h['content-length'])
    if (!encoded && h['content-length'] !== undefined && Number.isFinite(length)) {
      await this.allocate(length)
      this.total = length
      seg.end = length
    }
    // 有些服务器对 bytes=0- 回 200，但其实支持断点，后面再试探一次
    if (encoded || !/bytes/i.test(h['accept-ranges'] ?? '')) this.noRange = true
  }

  private async canSplit(first: Segment): Promise<boolean> {
    if (this.total === null || this.noRange || this.maxConnections < 2) return false
    if (this.ranged) return true
    if (this.total < 2 * MIN_PER_CONNECTION) return false
    const probeAt = Math.floor(this.total / 2)
    try {
      const { res } = await this.openRange(probeAt, probeAt + 1, false)
      const ok = res.statusCode === 206 && parseContentRange(res.headers['content-range'])?.start === probeAt
      res.destroy()
      this.ranged = ok && first.owner !== null
    } catch {
      this.ranged = false
    }
    if (!this.ranged) this.noRange = true
    return this.ranged
  }

  private remaining(): number {
    return this.segs.reduce((n, s) => n + s.end - (s.owner?.recv ?? s.pos), 0)
  }
  private targetConnections(): number {
    return Math.max(1, Math.min(this.maxConnections, Math.ceil(this.remaining() / MIN_PER_CONNECTION)))
  }

  /** 开始时把最大的几段切到和连接数一样多。 */
  private partition(): void {
    const want = this.targetConnections()
    const open = (): number => this.segs.filter((s) => s.pos < s.end).length
    if (open() === 1) {
      const s = this.segs.find((x) => x.pos < x.end)!
      const from = s.owner?.recv ?? s.pos
      const size = Math.ceil((s.end - from) / want)
      if (want < 2 || size < MIN_SPLIT) return
      const end = s.end
      s.end = from + size
      const added: Segment[] = []
      for (let p = s.end; p < end; p += size) added.push({ start: p, end: Math.min(end, p + size), pos: p, owner: null })
      this.segs.splice(this.segs.indexOf(s) + 1, 0, ...added)
      return
    }
    while (open() < want && this.split()) {
      /* 续传时已有多段，继续拆到够用 */
    }
  }

  private split(): Segment | null {
    let best: Segment | null = null
    let bestLeft = 2 * MIN_SPLIT
    for (const s of this.segs) {
      const left = s.end - (s.owner?.recv ?? s.pos)
      if (left >= bestLeft) {
        best = s
        bestLeft = left
      }
    }
    if (!best) return null
    const mid = best.end - Math.floor(bestLeft / 2)
    const tail: Segment = { start: mid, end: best.end, pos: mid, owner: null }
    best.end = mid
    this.segs.splice(this.segs.indexOf(best) + 1, 0, tail)
    return tail
  }

  /** 合并已完成的相邻段，段数不会无限增长。 */
  private compact(): void {
    for (let i = this.segs.length - 2; i >= 0; i--) {
      const a = this.segs[i]
      const b = this.segs[i + 1]
      if (!a.owner && a.pos >= a.end && b.start === a.end) {
        b.start = a.start
        this.segs.splice(i, 1)
      }
    }
  }

  private claim(): Segment | null {
    this.compact()
    return this.segs.find((s) => !s.owner && s.pos < s.end) ?? (this.ranged ? this.split() : null)
  }

  // ── 单条连接 ────────────────────────────────────────────────

  private async work(seg?: Segment, opened?: Opened): Promise<void> {
    const w: Worker = {
      seg: null, abort: null, recv: 0, streaming: false, throttled: false,
      lastActivity: 0, streamSince: 0, bytes: 0, reconnects: 0
    }
    this.workers.add(w)
    let failures = 0
    try {
      while (!this.session.signal.aborted) {
        const s: Segment | null = seg ?? this.claim()
        const initial = opened
        seg = opened = undefined
        if (!s) return
        s.owner = w
        w.seg = s
        w.recv = s.pos
        const before = s.pos
        let gotHeaders = !!initial
        try {
          await this.fetchSegment(w, s, initial, () => (gotHeaders = true))
          failures = 0
        } catch (e) {
          if (this.session.signal.aborted) return
          if (isDiskError(e) || e instanceof RestartError || e instanceof FatalError || !this.ranged) return this.fail(e)
          if (s.pos > before) failures = 0
          failures++
          const others = [...this.workers].filter((x) => x !== w && x.streaming).length
          if (!gotHeaders && others > 0) {
            // 别的连接都好好的，唯独新连接被拒：服务器限制了连接数，见好就收
            this.maxConnections = Math.max(1, others)
            this.growAt = performance.now() + this.growDelay
            this.growDelay = Math.min(this.growDelay * 2, 120_000)
            return
          }
          if (failures > 3) return others > 0 ? undefined : this.fail(e)
          if (failures > 1) await sleep(250 * 2 ** failures, undefined, { signal: this.session.signal }).catch(() => {})
        } finally {
          s.owner = null
          w.seg = null
        }
      }
    } finally {
      this.workers.delete(w)
    }
  }

  private fail(e: unknown): void {
    this.fatal ??= e
    this.session.abort()
  }

  private async openRange(pos: number, end: number, first: boolean, signal?: AbortSignal): Promise<Opened & { until: number }> {
    const chunk = this.o.chunkSize
    let until = chunk ? Math.min(end, pos + chunk) : end
    if (until >= UNKNOWN_END) until = UNKNOWN_END
    const headers = { ...this.o.headers }
    if (!this.noRange) headers.Range = `bytes=${pos}-${until === UNKNOWN_END ? '' : until - 1}`
    const request = { headers, cookies: this.o.cookies, signal: signal ?? this.session.signal }
    const accepted = (o: Opened): boolean => o.res.statusCode === 206 || (first && o.res.statusCode === 200)
    let opened = await this.o.connector.open({ ...request, url: this.direct ?? this.o.url })
    if (this.direct && !accepted(opened) && opened.res.statusCode! < 500 && opened.res.statusCode !== 429) {
      // 真实地址常带时效签名，过期后回到原始链接重新跳转
      opened.res.destroy()
      this.direct = undefined
      opened = await this.o.connector.open({ ...request, url: this.o.url })
    }
    const { res } = opened
    const status = res.statusCode ?? 0
    if (accepted(opened)) {
      this.direct = opened.url
      return { ...opened, until }
    }
    res.destroy()
    if (status === 416 && first) {
      if (pos === 0 && parseContentRange(res.headers['content-range'])?.total === 0) {
        // 空文件：没有可请求的范围
        this.noRange = true
      }
      this.noRange ||= pos === 0
      throw new RestartError('服务器拒绝了分段下载请求，请重新下载。')
    }
    if (status === 200) throw new HttpError(200)
    throw new HttpError(status, Number(res.headers['retry-after']) || 0)
  }

  private async fetchSegment(w: Worker, seg: Segment, initial: Opened | undefined, onHeaders: () => void): Promise<void> {
    while (seg.pos < seg.end) {
      w.abort = new AbortController()
      const signal = AbortSignal.any([this.session.signal, w.abort.signal])
      let opened: Opened
      let until: number
      if (initial) {
        opened = initial
        const range = parseContentRange(initial.res.headers['content-range'])
        until = range ? range.end : seg.end
        // 首连用的是会话信号，这里补上单连接的中断能力
        w.abort.signal.addEventListener('abort', () => opened.res.destroy(new Error('reconnect')), { once: true })
      } else {
        const r = await this.openRange(seg.pos, seg.end, false, signal)
        const range = parseContentRange(r.res.headers['content-range'])
        if (!range || range.start !== seg.pos || (range.total !== null && range.total !== this.total)) {
          r.res.destroy()
          throw new RestartError('服务器上的文件已更新，请重新下载。')
        }
        opened = r
        until = range.end
      }
      initial = undefined
      onHeaders()
      await this.pump(w, seg, opened.res, until, signal)
    }
  }

  private async pump(w: Worker, seg: Segment, res: IncomingMessage, until: number, signal: AbortSignal): Promise<void> {
    let buffers: Buffer[] = []
    let size = 0
    let lastFlush = performance.now()
    const flush = async (): Promise<void> => {
      if (!size) return
      const batch = buffers
      const n = size
      buffers = []
      size = 0
      await writeAll(this.fh, batch, seg.pos)
      seg.pos += n
      lastFlush = performance.now()
    }
    const body = decoded(res)
    w.streaming = true
    w.lastActivity = w.streamSince = performance.now()
    w.bytes = 0
    try {
      for await (const chunk of body as AsyncIterable<Buffer>) {
        const room = seg.end - w.recv // 别的连接可能刚把后半段拿走，end 会变小
        if (room <= 0) break
        const data = chunk.length > room ? chunk.subarray(0, room) : chunk
        buffers.push(data)
        size += data.length
        w.recv += data.length
        w.bytes += data.length
        w.lastActivity = performance.now()
        this.meter.add(data.length)
        if (size >= FLUSH_SIZE || w.lastActivity - lastFlush > FLUSH_INTERVAL) await flush()
        // 正好收完本次请求的范围时不 break，让流自然结束，这条连接才能复用
        if (w.recv >= seg.end && w.recv < until) break
        if (this.o.limiter?.enabled) {
          w.throttled = true
          await this.o.limiter.take(data.length, signal).finally(() => (w.throttled = false))
          w.lastActivity = performance.now()
        }
      }
    } finally {
      w.streaming = false
      await flush() // 出错时也保住已经收到的数据
    }
    if (seg.end === UNKNOWN_END) {
      // 大小未知：流正常结束就是下载完了
      seg.end = seg.pos
      this.total = seg.pos
      return
    }
    if (seg.pos < seg.end && seg.pos < until) throw Object.assign(new Error('连接提前结束'), { code: 'ECONNRESET' })
  }

  /** 每秒巡检：断开卡死的连接，换掉明显拖后腿的连接。 */
  private watch(): void {
    const now = performance.now()
    const live = [...this.workers].filter((w) => w.streaming && w.seg)
    for (const w of live) {
      if (!w.throttled && now - w.lastActivity > STALL_TIMEOUT) w.abort?.abort(new Error('stall'))
    }
    if (!this.ranged || this.o.limiter?.enabled || live.length === 0) return
    const rate = (w: Worker): number => (w.bytes / Math.max(1, now - w.streamSince)) * 1000
    const rates = live.map(rate).sort((a, b) => a - b)
    if (live.length >= 3 || !this.typicalRate) this.typicalRate = rates[rates.length >> 1]
    const typical = this.typicalRate
    for (const w of live) {
      if (now - w.streamSince < 5000 || w.reconnects >= 3) continue
      const r = rate(w)
      const left = w.seg!.end - w.recv
      if (r < typical / 5 && left / Math.max(1, r) > 5) {
        w.reconnects++
        w.abort?.abort(new Error('slow'))
      }
    }
    // 之前因为被拒而减少的连接，隔一阵试着加回来
    const want = Math.min(this.o.connections, Math.ceil(this.remaining() / MIN_PER_CONNECTION))
    if (this.growAt && now > this.growAt && this.workers.size < want) {
      this.growAt = now + this.growDelay
      this.maxConnections = Math.max(this.maxConnections, this.workers.size + 1)
      this.jobs.push(this.work())
    }
  }

  private retryable(e: unknown, attempts: number): boolean {
    if (e instanceof FatalError || e instanceof RestartError || isDiskError(e) || isCertError(e)) return false
    if (e instanceof HttpError) {
      if (e.status === 429 || e.status === 408 || e.status >= 500) return true
      return e.status === 403 && attempts < 1
    }
    return true
  }
}

function decoded(res: IncomingMessage): NodeJS.ReadableStream {
  const enc = (res.headers['content-encoding'] ?? '').toLowerCase()
  const unzip = enc === 'gzip' || enc === 'x-gzip' ? createGunzip() : enc === 'deflate' ? createInflate() : enc === 'br' ? createBrotliDecompress() : null
  return unzip ? pipeline(res, unzip, () => {}) : res
}

async function writeAll(fh: FileHandle, buffers: Buffer[], position: number): Promise<void> {
  while (buffers.length) {
    let { bytesWritten } = await fh.writev(buffers, position)
    if (bytesWritten <= 0) throw Object.assign(new Error('文件写入失败，请检查磁盘状态。'), { code: 'EIO' })
    position += bytesWritten
    let i = 0
    while (i < buffers.length && bytesWritten >= buffers[i].length) bytesWritten -= buffers[i++].length
    buffers = buffers.slice(i)
    if (bytesWritten) buffers[0] = buffers[0].subarray(bytesWritten)
  }
}

/** 解析 “bytes 0-99/1000”，end 返回不含的终点。 */
export function parseContentRange(v: string | undefined): { start: number; end: number; total: number | null } | null {
  const m = /^bytes\s+(?:(\d+)-(\d+)|\*)\/(\d+|\*)$/i.exec((v ?? '').trim())
  if (!m) return null
  return { start: Number(m[1] ?? 0), end: Number(m[2] ?? -1) + 1, total: m[3] === '*' ? null : Number(m[3]) }
}

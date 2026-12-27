import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { magnetHash } from '@shared/magnet'
import type { Ops, Reply, StartOptions, TorrentMeta, TorrentProgress } from '../torrent/protocol'
import { FatalError, StoppedError } from './engine/errors'

export interface Child {
  post(m: unknown): void
  onMessage(cb: (m: Reply) => void): void
  onExit(cb: () => void): void
  kill(): void
}
interface Deps {
  /** 存放种子文件的目录 */
  dir: string
  spawn: () => Child
  /** 不经过代理软件的虚拟网卡 */
  direct: () => boolean
  loopback?: boolean
}
/** BT 进程退出了；任务可以等它重启后接着下 */
class GoneError extends Error {}

const IDLE = 60_000
const MAX_FAILS = 5

/** 管理 BT 进程：用到时才启动，闲下来就关掉，意外退出后自动重启并接着下。 */
export class Torrents {
  private child: Child | null = null
  private nextId = 1
  private calls = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>()
  private downloads = new Map<string, { onProgress(p: TorrentProgress): void; pieces: Uint8Array | null }>()
  private fetches = new Map<string, { data: Promise<TorrentMeta>; users: number }>()
  private idle: NodeJS.Timeout | null = null
  private limit = 0
  private nodes: string[] | null = null

  constructor(private d: Deps) {}

  // ── 种子信息 ────────────────────────────────────────────────

  private file(hash: string): string {
    return join(this.d.dir, `${hash}.torrent`)
  }
  /** 认出种子文件并存一份，之后凭磁力链接就能找到它 */
  async read(data: Uint8Array): Promise<TorrentMeta> {
    const meta = await this.call('parse', data)
    await mkdir(this.d.dir, { recursive: true })
    await writeFile(this.file(meta.hash), data)
    return meta
  }
  /** 本机有种子文件就直接用，没有就从其他用户那里取。同一个种子同时只取一次 */
  async info(url: string, signal: AbortSignal): Promise<TorrentMeta> {
    const hash = magnetHash(url)
    if (!hash) throw new FatalError('磁力链接无效，或暂不支持该类型的磁力链接。')
    const saved = await readFile(this.file(hash)).catch(() => null)
    if (saved) return this.call('parse', saved)
    let f = this.fetches.get(hash)
    if (!f) {
      f = { users: 0, data: this.retry(() => this.call('fetch', url), () => !this.fetches.has(hash)).then((data) => this.read(data)).finally(() => this.fetches.delete(hash)) }
      f.data.catch(() => {})
      this.fetches.set(hash, f)
    }
    f.users++
    try {
      return await abortable(f.data, signal)
    } finally {
      if (!--f.users && this.fetches.delete(hash)) void this.call('cancel', hash).catch(() => {})
    }
  }
  /** 清理已没有记录在用的种子文件 */
  async prune(urls: string[]): Promise<void> {
    const keep = new Set(urls.map((u) => `${magnetHash(u)}.torrent`))
    for (const f of await readdir(this.d.dir).catch(() => [])) {
      if (f.endsWith('.torrent') && !keep.has(f)) await rm(join(this.d.dir, f), { force: true }).catch(() => {})
    }
  }

  // ── 下载 ──────────────────────────────────────────────────

  /** 下完返回；中止时抛出 StoppedError，断点交给 onPieces */
  async download(
    o: Omit<StartOptions, 'data'> & { hash: string }, on: { progress(p: TorrentProgress): void; pieces(p: Uint8Array | null): void }, signal: AbortSignal
  ): Promise<void> {
    const { hash, key, dir, files } = o
    const data = await readFile(this.file(hash))
    const entry = { onProgress: on.progress, pieces: o.pieces }
    this.downloads.set(key, entry)
    try {
      await this.retry(() => {
        signal.throwIfAborted()
        const { pieces } = entry
        entry.pieces = null // 用掉就作废：万一意外退出，已有数据要重新校验，不能相信旧断点
        return abortable(this.call('start', { key, dir, files, data, pieces }), signal)
      }, () => signal.aborted)
    } catch (e) {
      if (!signal.aborted) throw e
      if (this.child) entry.pieces = await this.call('stop', key).catch(() => entry.pieces)
      on.pieces(entry.pieces)
      throw new StoppedError('stopped')
    } finally {
      this.downloads.delete(key)
      this.rest()
    }
  }
  /** 字节/秒，0 为不限 */
  setLimit(rate: number): void {
    if (rate === this.limit) return
    this.limit = rate
    if (this.child) void this.call('limit', rate).catch(() => {})
  }
  /** 网络设置变了，重启进程；正在下载的会从断点继续 */
  async restart(): Promise<void> {
    if (!this.child) return
    for (const [key, d] of this.downloads) d.pieces = await this.call('stop', key).catch(() => null)
    this.close()
  }
  close(): void {
    this.child?.kill()
    this.gone(this.child)
  }

  // ── 进程 ──────────────────────────────────────────────────

  private async retry<T>(fn: () => Promise<T>, cancelled: () => boolean): Promise<T> {
    for (let fails = 0; ; ) {
      const begun = Date.now()
      try {
        return await fn()
      } catch (e) {
        if (!(e instanceof GoneError) || cancelled()) throw e // 主动停下的，不再重启
        if (Date.now() - begun > 60_000) fails = 0
        if (++fails > MAX_FAILS) throw new FatalError('BT 下载组件多次意外退出，请重新启动 Snowfall 后重试。')
        await sleep(300 * fails)
      }
    }
  }

  private async call<K extends keyof Ops>(op: K, ...args: Parameters<Ops[K]>): Promise<ReturnType<Ops[K]>> {
    this.nodes ??= await readFile(join(this.d.dir, 'nodes.json'), 'utf8').then(JSON.parse, () => []) as string[]
    if (!this.child) {
      const child = this.d.spawn()
      this.child = child
      child.onExit(() => this.gone(child))
      child.onMessage((m) => {
        if (child === this.child) this.receive(m)
      })
      void this.send('init', { direct: this.d.direct(), loopback: !!this.d.loopback, nodes: this.nodes, limit: this.limit }).catch(() => {})
    }
    try {
      return await this.send(op, ...args)
    } finally {
      this.rest()
    }
  }
  private send<K extends keyof Ops>(op: K, ...args: Parameters<Ops[K]>): Promise<ReturnType<Ops[K]>> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.calls.set(id, { resolve: resolve as (v: unknown) => void, reject })
      this.child!.post({ id, op, args })
    })
  }
  private receive(m: Reply): void {
    if ('progress' in m) for (const [key, p] of m.progress) this.downloads.get(key)?.onProgress(p)
    else if ('leaving' in m) {
      for (const [key, pieces] of m.leaving) {
        const d = this.downloads.get(key)
        if (d) d.pieces = pieces
      }
    } else {
      const c = this.calls.get(m.id)
      this.calls.delete(m.id)
      if ('error' in m) c?.reject(Object.assign(new Error(m.error.message), { code: m.error.code }))
      else c?.resolve(m.value)
    }
  }
  private gone(child: Child | null): void {
    if (!child || child !== this.child) return
    this.child = null
    const calls = [...this.calls.values()]
    this.calls.clear()
    for (const c of calls) c.reject(new GoneError('gone'))
  }
  /** 一段时间没有任务就关掉进程，不在后台占用网络 */
  private rest(): void {
    if (this.idle) clearTimeout(this.idle)
    this.idle = setTimeout(async () => {
      if (!this.child || this.downloads.size || this.fetches.size || this.calls.size) return
      const nodes = await this.call('leave').catch(() => [])
      if (nodes.length) {
        this.nodes = nodes
        await writeFile(join(this.d.dir, 'nodes.json'), JSON.stringify(nodes)).catch(() => {})
      }
      if (!this.downloads.size && !this.fetches.size && !this.calls.size) this.close()
    }, IDLE)
    this.idle.unref()
  }
}

function abortable<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = (): void => reject(signal.reason)
    signal.addEventListener('abort', stop, { once: true })
    if (signal.aborted) stop()
    p.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
  })
}

import { constants } from 'node:fs'
import { type FileHandle, mkdir, open } from 'node:fs/promises'
import { join } from 'node:path'

type Done<T = unknown> = (e: Error | null, value?: T) => void
interface Entry {
  path: string
  offset: number
  length: number
  /** 补齐用的空文件，全是 0，不用存 */
  pad: boolean
  handle: Promise<FileHandle> | null
  users: number
}
const MAX_OPEN = 48

/**
 * 种子数据的读写。文件按序号命名（0、1、2…），完全不用种子里写的路径，
 * 这样恶意种子没法写到别处，重名、超长、系统不允许的文件名也都不成问题。
 */
export default class DiskStore {
  private files: Entry[]
  private opened = new Set<Entry>()
  private pending = new Set<Promise<unknown>>()
  private ready: Promise<unknown> | null = null
  private closed = false
  private length: number
  private dir: string

  constructor(public chunkLength: number, o: { path: string; length: number; files: { length: number; offset: number; pad?: boolean }[] }) {
    this.dir = o.path
    this.length = o.length
    this.files = o.files.map((f, i) => ({ path: join(o.path, String(i)), offset: f.offset, length: f.length, pad: !!f.pad, handle: null, users: 0 }))
  }

  put(index: number, buf: Uint8Array, cb: Done): void {
    this.run(async () => {
      this.ready ??= mkdir(this.dir, { recursive: true })
      await this.ready
      await this.each(index * this.chunkLength, buf.length, true, async (h, at, from, to) => {
        for (let p = from; p < to; ) p += (await h.write(buf, p, to - p, at + p - from)).bytesWritten
      })
    }, cb)
  }

  get(index: number, o: { offset?: number; length?: number } | null | Done<Uint8Array>, cb?: Done<Uint8Array>): void {
    if (typeof o === 'function') return this.get(index, null, o)
    const start = index * this.chunkLength + (o?.offset ?? 0)
    const size = o?.length ?? Math.min(this.chunkLength, this.length - index * this.chunkLength) - (o?.offset ?? 0)
    this.run(async () => {
      const buf = new Uint8Array(size)
      await this.each(start, size, false, async (h, at, from, to) => {
        for (let p = from; p < to; ) {
          const { bytesRead } = await h.read(buf, p, to - p, at + p - from)
          if (!bytesRead) throw new Error('short read')
          p += bytesRead
        }
      })
      return buf
    }, cb!)
  }

  /** 等正在写的都落到文件里再关 */
  async finish(): Promise<void> {
    this.closed = true
    while (this.pending.size) await Promise.allSettled(this.pending)
    await Promise.allSettled([...this.opened].map(async (f) => (await f.handle)?.close()))
    this.opened.clear()
  }
  close(cb?: Done): void {
    void this.finish().then(() => cb?.(null))
  }
  destroy(cb?: Done): void {
    this.close(cb)
  }

  private run<T>(fn: () => Promise<T>, cb: Done<T>): void {
    if (this.closed) return queueMicrotask(() => cb(new Error('Storage is closed')))
    const job = fn()
    this.pending.add(job)
    const end = (): void => void this.pending.delete(job)
    job.then((v) => { end(); cb(null, v) }, (e) => { end(); cb(e) })
  }

  /** 一个分块可能横跨好几个文件 */
  private async each(start: number, size: number, write: boolean, fn: (h: FileHandle, at: number, from: number, to: number) => Promise<void>): Promise<void> {
    const end = start + size
    await Promise.all(
      this.files.map(async (f) => {
        const from = Math.max(start, f.offset)
        const to = Math.min(end, f.offset + f.length)
        if (from >= to || f.pad) return
        f.users++
        try {
          if (!f.handle) {
            f.handle = open(f.path, constants.O_RDWR | (write ? constants.O_CREAT : 0))
            this.opened.add(f)
          }
          let h: FileHandle
          try {
            h = await f.handle
          } catch (e) {
            f.handle = null
            this.opened.delete(f)
            throw e
          }
          await fn(h, from - f.offset, from - start, to - start)
        } finally {
          f.users--
          this.trim()
        }
      })
    )
  }

  /** 文件很多的种子，不能一直开着所有文件 */
  private trim(): void {
    for (const f of this.opened) {
      if (this.opened.size <= MAX_OPEN) return
      if (f.users) continue
      this.opened.delete(f)
      const { handle } = f
      f.handle = null
      const job = handle!.then((h) => h.close())
      this.pending.add(job)
      void job.finally(() => this.pending.delete(job))
    }
  }
}

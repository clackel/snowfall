import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Connector } from '../src/main/engine/connector'
import { isExpired, StoppedError } from '../src/main/engine/errors'
import { RateLimiter } from '../src/main/engine/limiter'
import { type ResumeState, SegmentedDownload, type SegmentedOptions } from '../src/main/engine/segmented'
import { type ServerOptions, TestServer } from './server'

const MB = 1024 * 1024
let dir: string
let server: TestServer
let connector: Connector
const file = (): string => join(dir, 'out.part')

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'snowfall-'))
  connector = new Connector()
})
afterEach(async () => {
  connector.destroy()
  server?.stop()
  await rm(dir, { recursive: true, force: true })
})

const serve = async (size: number, o?: ServerOptions): Promise<TestServer> => (server = await new TestServer(size, o).start())
const job = (o: Partial<SegmentedOptions> = {}): SegmentedDownload =>
  new SegmentedDownload({ url: server.url, file: file(), connections: 8, connector, ...o })
const verify = async (): Promise<void> => {
  const got = await readFile(file())
  expect(got.length).toBe(server.data.length)
  expect(createHash('sha256').update(got).digest('hex')).toBe(server.sha())
}
const until = async (ok: () => boolean): Promise<void> => {
  while (!ok()) await new Promise((r) => setTimeout(r, 10))
}

describe('分段下载', () => {
  it('多连接下载，内容完全一致', async () => {
    await serve(40 * MB + 12345, { perConnection: 20 * MB })
    await job().run()
    await verify()
    expect(server.peak).toBeGreaterThanOrEqual(6)
  })

  it('单连接被限速时，多连接明显更快', async () => {
    await serve(12 * MB, { perConnection: 2 * MB })
    const t0 = performance.now()
    await job({ connections: 12 }).run()
    const seconds = (performance.now() - t0) / 1000
    await verify()
    expect(seconds).toBeLessThan(3) // 单连接需要 6 秒
  })

  it('小文件不会开多余的连接', async () => {
    await serve(300 * 1024)
    await job().run()
    await verify()
    expect(server.requests.length).toBe(1)
  })

  it('服务器不支持断点时退回单连接', async () => {
    await serve(5 * MB, { range: 'no' })
    const j = job()
    await j.run()
    await verify()
    expect(j.snapshot().resumable).toBe(false)
    expect(server.requests.length).toBe(1)
  })

  it('首个请求回 200 但其实支持断点，也能多连接', async () => {
    await serve(12 * MB, { range: 'lie', perConnection: 6 * MB })
    await job().run()
    await verify()
    expect(server.peak).toBeGreaterThan(3)
  })

  it('服务器限制连接数时自动减少，不报错', async () => {
    await serve(12 * MB, { maxConnections: 3, perConnection: 8 * MB })
    await job({ connections: 16 }).run()
    await verify()
    expect(server.peak).toBeLessThanOrEqual(3)
  })

  it('连接反复中断也能下完', async () => {
    await serve(16 * MB, { dropAfter: 700 * 1024, dropTimes: 20 })
    await job().run()
    await verify()
  })

  it('暂停后从断点继续，不重复下载', async () => {
    await serve(24 * MB, { perConnection: 3 * MB })
    let state: ResumeState | null = null
    const a = job({ onState: (s) => (state = s) })
    const running = a.run()
    await until(() => a.snapshot().received > 8 * MB)
    await a.stop()
    await expect(running).rejects.toBeInstanceOf(StoppedError)
    const saved = state! as ResumeState
    const done = saved.segments.reduce((n, [s, , p]) => n + p - s, 0)
    expect(done).toBeGreaterThanOrEqual(8 * MB)

    server.requests.length = 0
    server.o.perConnection = undefined
    const b = job({ state: JSON.parse(JSON.stringify(saved)) })
    await b.run()
    await verify()
    expect(server.requests.every((r) => r.range !== 'bytes=0-')).toBe(true)
  })

  it('续传时发现文件已更新，自动从头下载', async () => {
    await serve(12 * MB, { perConnection: 3 * MB })
    let state: ResumeState | null = null
    const a = job({ onState: (s) => (state = s) })
    const running = a.run()
    await until(() => a.snapshot().received > 4 * MB)
    await a.stop()
    await expect(running).rejects.toBeInstanceOf(StoppedError)
    const old = server
    server = new TestServer(12 * MB)
    server.etag = '"v2"'
    await server.start()
    await job({ state }).run()
    await verify()
    old.stop()
  })

  it('大小未知的流', async () => {
    await serve(3 * MB, { range: 'no', noLength: true })
    expect(await job().run()).toBe(3 * MB)
    await verify()
  })

  it('空文件', async () => {
    await serve(0)
    expect(await job().run()).toBe(0)
    await verify()
  })

  it('服务器强行压缩时自动解压', async () => {
    await serve(1 * MB, { gzip: true })
    await job().run()
    await verify()
  })

  it('按块请求（用于对大范围限速的网站）', async () => {
    await serve(12 * MB)
    await job({ chunkSize: 1 * MB, connections: 4 }).run()
    await verify()
    for (const r of server.requests) {
      const [a, b] = r.range!.slice(6).split('-').map(Number)
      expect(b - a).toBeLessThan(1 * MB)
    }
  })

  it('跳转并带上途中下发的 Cookie', async () => {
    await serve(3 * MB)
    await job({ url: `http://127.0.0.1:${server.port}/redirect` }).run()
    await verify()
    expect(server.requests[1].cookie).toBe('pass=ok')
  })

  it('404 立刻报错，不反复重试', async () => {
    await serve(1)
    await expect(job({ url: `http://127.0.0.1:${server.port}/missing` }).run()).rejects.toThrow('404')
    expect(server.requests.length).toBe(1)
  })

  it('本该是文件却返回网页时给出明确提示', async () => {
    await serve(1000, { headers: { 'Content-Type': 'text/html' } })
    await expect(job({ mime: 'application/zip' }).run()).rejects.toThrow('需要登录')
  })

  it('续传时链接已过期：不管回 403 还是报错内容，都不清空已下载的部分', async () => {
    await serve(12 * MB, { perConnection: 3 * MB, headers: { 'Content-Type': 'application/zip' } })
    let state: ResumeState | null = null
    const a = job({ mime: 'application/zip', onState: (s) => (state = s) })
    const running = a.run()
    await until(() => a.snapshot().received > 4 * MB)
    await a.stop()
    await expect(running).rejects.toBeInstanceOf(StoppedError)
    server.o.perConnection = undefined
    for (const as of ['json', 'forbidden'] as const) {
      server.o.expired = { mark: 'file', as }
      const e = await job({ mime: 'application/zip', state }).run().catch((x) => x)
      expect(isExpired(e)).toBe(true)
    }
    server.o.expired = undefined
    server.requests.length = 0
    await job({ mime: 'application/zip', state }).run()
    await verify()
    expect(server.requests.some((r) => r.range === 'bytes=0-')).toBe(false)
  })

  it('限速生效', async () => {
    await serve(4 * MB)
    const t0 = performance.now()
    await job({ limiter: new RateLimiter(2 * MB) }).run()
    const seconds = (performance.now() - t0) / 1000
    await verify()
    expect(seconds).toBeGreaterThan(1.7)
    expect(seconds).toBeLessThan(3)
  })
})

it('某条连接卡死时会换新连接', { timeout: 45_000 }, async () => {
  await serve(8 * MB, { stallRequest: 3 })
  await job().run()
  await verify()
})

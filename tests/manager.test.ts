import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Settings, Task } from '../src/shared/types'
import { EXTENSION_IDS } from '../src/shared/bridge'
import { startBridge } from '../src/main/bridge'
import { ProxyRouter } from '../src/main/engine/proxy'
import { Manager } from '../src/main/manager'
import { samples } from '../src/main/same-file'
import { Store } from '../src/main/store'
import { Tools } from '../src/main/tools'
import { type ServerOptions, TestServer } from './server'
import { noTorrents } from './swarm'

const MB = 1024 * 1024
let dir: string
let server: TestServer
let store: Store
let manager: Manager
let settings: Settings
const trashed: string[] = []
let idle = 0

const boot = (): Manager => {
  store = new Store(join(dir, 'test.db'))
  return (manager = new Manager({
    store, settings: () => settings, userAgent: 'test',
    torrents: noTorrents, tools: new Tools({ bundled: join(dir, 'none'), userDir: dir, nodePath: process.execPath }),
    router: new ProxyRouter(() => settings, async () => null),
    trash: async (p) => void trashed.push(p),
    onChanged: () => {}, onLive: () => {}, onFinished: () => {}, onIdle: () => void idle++
  }))
}
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'snowfall-'))
  settings = {
    dir: join(dir, 'dl'), sortIntoFolders: false, connections: 8, maxConcurrent: 2, speedLimit: 0, limitWhen: 'always', limitFrom: 0, limitTo: 0, proxyMode: 'none', proxyUrl: '', proxyWhen: 'fallback', proxySites: '', directSites: '', torrentDirect: true,
    videoCodec: 'compat', cookiesFrom: '', browserTakeover: true, confirmTakeover: false, resumeOnLaunch: true, openAtLogin: false, notify: false, checkUpdates: false, notifiedVersion: '', theme: 'system'
  }
  trashed.length = 0
  idle = 0
  boot()
})
afterEach(async () => {
  await manager.close()
  store.close()
  server?.stop()
  await rm(dir, { recursive: true, force: true })
})
const serve = async (size: number, o?: ServerOptions): Promise<void> => void (server = await new TestServer(size, o).start())
const task = (id: string): Task => store.get(id)!
const wait = async (ok: () => boolean): Promise<void> => {
  while (!ok()) await new Promise((r) => setTimeout(r, 15))
}
const sha = async (p: string): Promise<string> => createHash('sha256').update(await readFile(p)).digest('hex')

describe('任务', () => {
  it('下载到完成：改名、记录、清除敏感信息', async () => {
    await serve(5 * MB)
    const [t] = manager.add([{ url: server.url }], { cookies: [{ name: 's', value: 'secret', domain: '127.0.0.1', path: '/' }] })
    await wait(() => task(t.id).status === 'done')
    const d = task(t.id)
    expect(d.name).toBe('file.bin')
    expect(d.size).toBe(5 * MB)
    expect(await sha(d.path!)).toBe(server.sha())
    expect(await readdir(settings.dir)).toEqual(['file.bin'])
    expect(server.requests[0].cookie).toBe('s=secret')
    expect(store.get(t.id)!.secret).toEqual({})
  })

  it('同名文件不覆盖；同时下载也不冲突', async () => {
    settings.maxConcurrent = 6
    await serve(2 * MB)
    const added = manager.add([1, 2, 3, 4, 5, 6].map((n) => ({ url: `${server.url}?${n}` })))
    await wait(() => added.every((t) => /done|failed/.test(task(t.id).status)))
    const files = await readdir(settings.dir)
    expect(files.sort()).toEqual(['file (1).bin', 'file (2).bin', 'file (3).bin', 'file (4).bin', 'file (5).bin', 'file.bin'])
    for (const f of files) expect(await sha(join(settings.dir, f))).toBe(server.sha())
  })

  it('遵守同时下载数', async () => {
    await serve(2 * MB, { perConnection: 2 * MB })
    const added = manager.add([1, 2, 3].map((n) => ({ url: `${server.url}?${n}` })))
    await wait(() => added.filter((t) => task(t.id).status === 'running').length === 2)
    expect(task(added[2].id).status).toBe('queued')
    await wait(() => added.every((t) => task(t.id).status === 'done'))
  })

  it('退出应用再打开，从断点继续', async () => {
    await serve(16 * MB, { perConnection: 1 * MB })
    const [t] = manager.add([{ url: server.url }])
    await wait(() => task(t.id).status === 'running')
    await new Promise((r) => setTimeout(r, 1000))
    await manager.close()
    const saved = store.get(t.id)!
    expect(saved.received).toBeGreaterThan(3 * MB)
    store.close()
    server.o.perConnection = undefined
    server.requests.length = 0
    boot()
    manager.pump()
    await wait(() => task(t.id).status === 'done')
    expect(await sha(task(t.id).path!)).toBe(server.sha())
    expect(server.requests.some((r) => r.range === 'bytes=0-')).toBe(false)
  })

  it('还在连接时退出应用，不算下载失败', async () => {
    await serve(MB)
    const [t] = manager.add([{ url: server.url }])
    await manager.close()
    expect(task(t.id)).toMatchObject({ status: 'running', error: null })
    store.close()
    boot()
    manager.pump()
    await wait(() => task(t.id).status === 'done')
  })

  it('暂停、继续、删除并清理临时文件', async () => {
    await serve(16 * MB, { perConnection: 1 * MB })
    const [t] = manager.add([{ url: server.url }])
    await wait(() => existsSync(join(settings.dir, 'file.bin.snowfall')))
    await manager.pause([t.id])
    expect(task(t.id).status).toBe('paused')
    manager.resume([t.id])
    expect(task(t.id).status).toBe('running')
    await manager.remove([t.id], false)
    expect(store.get(t.id)).toBeNull()
    expect(await readdir(settings.dir)).toEqual([])
  })

  it('失败后给出原因并能重试；网页不当成文件保存', async () => {
    await serve(1000)
    const [a] = manager.add([{ url: `http://127.0.0.1:${server.port}/missing` }])
    await wait(() => task(a.id).status === 'failed')
    expect(task(a.id).error).toContain('404')
    server.o.headers = { 'Content-Type': 'text/html' }
    const [b] = manager.add([{ url: `http://127.0.0.1:${server.port}/page` }])
    await wait(() => task(b.id).status === 'failed')
    expect(task(b.id).error).toContain('网页')
  })

  it('百度网盘的分享链接说明正确的下载方法，不影响同一批里的其他链接', async () => {
    await serve(1000)
    const share = 'https://pan.baidu.com/s/1abc?pwd=1234'
    await expect(manager.inspect(share)).rejects.toThrow('百度网盘的分享链接无法直接下载')
    const [a, b] = manager.add([{ url: share }, { url: server.url }])
    await wait(() => task(a.id).status === 'failed' && task(b.id).status === 'done')
    expect(task(a.id).error).toContain('登录后点击“下载”')
  })

  it('删除已完成任务时，文件移到回收站而不是直接删除', async () => {
    await serve(1000)
    const [t] = manager.add([{ url: server.url }])
    await wait(() => task(t.id).status === 'done')
    const { path } = task(t.id)
    await manager.remove([t.id], true)
    expect(trashed).toEqual([path])
    expect((await stat(path!)).size).toBe(1000)
  })

  it('按类型分文件夹', async () => {
    settings.sortIntoFolders = true
    await serve(1000)
    const [t] = manager.add([{ url: server.url, name: 'a.zip', mime: '' }])
    await wait(() => task(t.id).status === 'done')
    expect(task(t.id).path).toBe(join(settings.dir, 'Compressed', 'a.zip'))
  })
  it('分类文件夹和 IDM 一致；自己选的位置不再套一层', async () => {
    settings.sortIntoFolders = true
    await serve(1000)
    const names = ['a.mp4', 'a.mp3', 'a.pdf', 'a.exe', 'a.jpg', 'a.xyz']
    const added = manager.add(names.map((name) => ({ url: `${server.url}?${name}`, name, mime: '' })))
    const [own] = manager.add([{ url: server.url, name: 'b.zip', mime: '', dir: join(dir, 'mine') }])
    await wait(() => [...added, own].every((t) => task(t.id).status === 'done'))
    expect(added.map((t) => task(t.id).path!.slice(settings.dir.length + 1))).toEqual([
      join('Video', 'a.mp4'), join('Music', 'a.mp3'), join('Documents', 'a.pdf'), join('Programs', 'a.exe'), 'a.jpg', 'a.xyz'
    ])
    expect(task(own.id).path).toBe(join(dir, 'mine', 'b.zip'))
  })
  it('链接里看不出类型时，连上以后再决定放哪个文件夹', async () => {
    settings.sortIntoFolders = true
    await serve(1000, { headers: { 'Content-Disposition': 'attachment; filename="report.pdf"' } })
    const [t] = manager.add([{ url: `http://127.0.0.1:${server.port}/get?id=1` }])
    await wait(() => /done|failed/.test(task(t.id).status))
    expect(task(t.id).path).toBe(join(settings.dir, 'Documents', 'report.pdf'))
  })
})

describe('排队与定时', () => {
  const started = (): string[] => server.requests.map((r) => r.url).filter((u, i, all) => all.indexOf(u) === i)

  it('优先下载的排到最前面，重新打开后仍然有效', async () => {
    settings.maxConcurrent = 1
    await serve(2 * MB, { perConnection: 256 * 1024 })
    const [a, b, c, d] = manager.add([1, 2, 3, 4].map((n) => ({ url: `${server.url}?${n}`, kind: 'file' as const })))
    await wait(() => task(a.id).status === 'running')
    manager.prioritize([d.id])
    expect(task(d.id).rank).toBe(1)
    await manager.close()
    store.close()
    server.o.perConnection = undefined
    server.requests.length = 0
    boot()
    manager.pump()
    await wait(() => [a, b, c, d].every((t) => task(t.id).status === 'done'))
    expect(started().map((u) => u.at(-1))).toEqual(['4', '1', '2', '3'])
    expect(idle).toBe(1)
  })

  it('定时的不提前开始；到时间后自动开始', async () => {
    await serve(MB)
    const [t] = manager.add([{ url: server.url, startAt: Date.now() + 700 }])
    manager.pump()
    await new Promise((r) => setTimeout(r, 300))
    expect(server.requests).toHaveLength(0)
    expect(task(t.id)).toMatchObject({ status: 'queued' })
    expect([manager.waiting, manager.busy]).toEqual([true, true])
    await new Promise((r) => setTimeout(r, 450))
    manager.pump()
    await wait(() => task(t.id).status === 'done')
    expect(task(t.id).startAt).toBe(null)
  })

  it('到时间后不需要任何操作就会开始', { timeout: 15_000 }, async () => {
    await serve(MB)
    const [t] = manager.add([{ url: server.url, startAt: Date.now() + 500 }])
    await wait(() => task(t.id).status === 'done')
  })

  it('定时的可以立即开始；没开“启动时继续”也不会丢掉约定的时间', async () => {
    settings.resumeOnLaunch = false
    await serve(MB)
    const later = Date.now() + 3600_000
    const [t] = manager.add([{ url: server.url, startAt: later }])
    await manager.close()
    store.close()
    boot()
    expect(task(t.id)).toMatchObject({ status: 'queued', startAt: later })
    manager.prioritize([t.id])
    await wait(() => task(t.id).status === 'done')
  })

  it('全部完成才算空闲：还有排队或定时的不算，手动暂停的不算', async () => {
    await serve(MB)
    const [a, b] = manager.add([{ url: server.url + '?a' }, { url: server.url + '?b', startAt: Date.now() + 3600_000 }])
    await wait(() => task(a.id).status === 'done')
    expect(idle).toBe(0)
    await manager.pause([b.id])
    expect(idle).toBe(0)
    manager.resume([b.id])
    await wait(() => task(b.id).status === 'done')
    expect(idle).toBe(1)
  })

  it('校验：一致、不一致都保留文件并记下结果；完成后也能核对', async () => {
    await serve(3 * MB)
    const [a, b, c] = manager.add([
      { url: server.url + '?a', hash: server.sha() }, { url: server.url + '?b', hash: '0'.repeat(64) }, { url: server.url + '?c' }
    ])
    await wait(() => [a, b, c].every((t) => task(t.id).status === 'done'))
    expect([a, b, c].map((t) => task(t.id).verified)).toEqual(['ok', 'bad', null])
    expect(existsSync(task(b.id).path!)).toBe(true)
    const md5 = createHash('md5').update(server.data).digest('hex')
    expect(await manager.verify(c.id, `${md5}  file.bin`)).toBe('ok')
    expect(task(c.id).verified).toBe('ok')
    await expect(manager.verify(c.id, '不是校验值')).rejects.toThrow('校验值无效')
    await rm(task(c.id).path!)
    await expect(manager.verify(c.id, md5)).rejects.toThrow('未找到该文件')
  })

  it('旧版本的数据库可以直接打开', async () => {
    const { DatabaseSync } = await import('node:sqlite')
    const file = join(dir, 'old.db')
    const db = new DatabaseSync(file)
    db.exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY, kind TEXT NOT NULL, url TEXT NOT NULL, pageUrl TEXT, name TEXT NOT NULL, dir TEXT NOT NULL,
      path TEXT, size INTEGER, received INTEGER NOT NULL, status TEXT NOT NULL, error TEXT, category TEXT NOT NULL,
      source TEXT NOT NULL, quality TEXT, createdAt INTEGER NOT NULL, finishedAt INTEGER, elapsedMs INTEGER NOT NULL, secret TEXT NOT NULL, proxied INTEGER NOT NULL DEFAULT 0);
      INSERT INTO tasks VALUES ('x','file','http://a/b',NULL,'b','/d',NULL,1,0,'paused',NULL,'other','manual',NULL,1,NULL,0,'{}',1)`)
    db.close()
    const old = new Store(file)
    expect(old.get('x')).toMatchObject({ proxied: 1, startAt: null, rank: 0, verified: null, note: null })
    old.save({ ...old.get('x')!, rank: 3 })
    old.close()
    const again = new Store(file)
    expect(again.get('x')!.rank).toBe(3)
    again.close()
  })
})

describe('记录查询', () => {
  it('按关键词、类型、状态、时间筛选，数量正确', async () => {
    await serve(1000)
    const names = ['年度报告.pdf', '100%_done.zip', 'movie.mp4', 'Setup.exe']
    const added = manager.add(names.map((name) => ({ url: `${server.url}?${encodeURIComponent(name)}`, name, mime: '' })))
    await wait(() => added.every((t) => task(t.id).status === 'done'))
    const find = (q: Parameters<Store['query']>[0]): string[] => store.query(q).items.map((t) => t.name)
    expect(find({ text: '报告' })).toEqual(['年度报告.pdf'])
    expect(find({ text: '100%_' })).toEqual(['100%_done.zip'])
    expect(find({ text: '%' }).length).toBe(2) // 只有两个网址里真的有 %，不当成通配符
    expect(find({ text: "'; DROP TABLE tasks; --" })).toEqual([])
    expect(find({ category: 'video' })).toEqual(['movie.mp4'])
    expect(find({ since: Date.now() + 1000 })).toEqual([])
    expect(find({ sort: 'name' })[0]).toBe('100%_done.zip')
    const p = store.query({ status: 'done', limit: 2 })
    expect([p.items.length, p.total, p.bytes, p.counts.done]).toEqual([2, 4, 4000, 4])
    manager.clearHistory()
    expect(store.query({}).total).toBe(0)
    expect((await readdir(settings.dir)).length).toBe(4)
  })
})

describe('过期链接续传', () => {
  const cookies = [{ name: 's', value: 'new', domain: '127.0.0.1', path: '/' }]
  const link = (sign: string): string => `${server.url}?sign=${sign}`
  /** 下到一半时链接过期，留下一个失败的任务 */
  const halfway = async (as: 'forbidden' | 'json' = 'forbidden'): Promise<Task> => {
    await serve(16 * MB, { perConnection: 1 * MB, headers: { 'Content-Type': 'application/zip' } })
    const [t] = manager.add([{ url: link('old') }])
    await new Promise((r) => setTimeout(r, 700))
    await manager.pause([t.id]) // 停下时会记下进度
    server.o.expired = { mark: 'sign=old', as }
    server.o.perConnection = undefined
    manager.resume([t.id])
    await wait(() => task(t.id).status === 'failed')
    return task(t.id)
  }
  const asked = (): number => server.requests.filter((q) => q.status === 206 && q.range !== 'bytes=0-').length

  it('先确认：认出没下完的文件，换上新链接接着下完', async () => {
    const old = await halfway()
    expect(old.error).toContain('已下载的部分仍然保留')
    expect(old.received).toBeGreaterThan(3 * MB)
    server.etag = '"另一台服务器"'.replace(/[^"]/g, 'x') // 换了服务器，版本标记也不同
    const r = await manager.takeover({ url: link('new').replace('127.0.0.1', 'localhost'), filename: '别的名字.bin', referrer: 'http://127.0.0.1/s', cookies }, true)
    if (r.found?.type !== 'file') throw new Error('type')
    expect(r.found.unfinished).toMatchObject({ id: old.id, received: old.received })
    expect(task(old.id).status).toBe('failed') // 确认之前什么都不动

    server.requests.length = 0
    const { url, name, size, mime } = r.found
    const [t] = manager.add([{ url, kind: 'file', name, size, mime, resume: old.id }])
    expect(t.id).toBe(old.id)
    await wait(() => /done|failed/.test(task(t.id).status))
    expect(task(t.id)).toMatchObject({ status: 'done', name: 'file.bin', error: null, pageUrl: 'http://127.0.0.1/s' })
    expect(await sha(task(t.id).path!)).toBe(server.sha())
    expect(await readdir(settings.dir)).toEqual(['file.bin'])
    expect(store.query({}).total).toBe(1)
    expect(server.requests.some((q) => q.range === 'bytes=0-')).toBe(false)
  })

  it('不用确认时直接接着下；链接过期后回报错内容的也一样', async () => {
    const old = await halfway('json')
    expect(old.error).toContain('已下载的部分仍然保留')
    const r = await manager.takeover({ url: link('new'), filename: 'file.bin', cookies })
    expect(r).toMatchObject({ accepted: true, id: old.id })
    await wait(() => task(old.id).status === 'done')
    expect(await sha(task(old.id).path!)).toBe(server.sha())
  })

  it('粘贴新链接也能认出来；选择重新下载时不动原来的任务', async () => {
    const old = await halfway()
    const found = await manager.inspect(link('new'))
    expect(found).toMatchObject({ type: 'file', unfinished: { id: old.id } })
    const [t] = manager.add([{ url: link('new'), kind: 'file', name: 'file.bin', size: 16 * MB, mime: 'application/zip' }])
    expect(t.id).not.toBe(old.id)
    await wait(() => task(t.id).status === 'done')
    expect(task(t.id).name).toBe('file (1).bin')
    expect(task(old.id)).toMatchObject({ status: 'failed', received: old.received })
  })

  it('大小相同但内容不同、大小不同、临时文件不在了，都当成新的下载', async () => {
    const old = await halfway()
    const mine = server.data
    const ask = async (): Promise<unknown> => (await manager.inspect(link('new')) as { unfinished: unknown }).unfinished
    server.data = Buffer.from(mine).fill(1, 0, 16 * MB)
    expect(await ask()).toBeNull()
    server.data = mine.subarray(0, 15 * MB)
    expect(await ask()).toBeNull()
    server.data = mine
    expect(await ask()).toMatchObject({ id: old.id })
    server.etag = '"v2"' // 同一个网站上的文件更新了
    expect(await ask()).toBeNull()
    server.etag = '"v1"'
    await rm(old.path + '.snowfall')
    expect(await ask()).toBeNull()
  })

  it('正在下载的任务不受影响；没有断点时不多问服务器', async () => {
    await serve(16 * MB, { perConnection: 1 * MB })
    const [t] = manager.add([{ url: link('a') }])
    await wait(() => existsSync(join(settings.dir, 'file.bin.snowfall')))
    expect(await manager.inspect(link('b'))).toMatchObject({ unfinished: null })
    await manager.remove([t.id], false)
    server.requests.length = 0
    expect(await manager.inspect(link('b'))).toMatchObject({ unfinished: null })
    expect([server.requests.length, asked()]).toEqual([1, 0])
  })

  it('抽查的位置都落在已下载的部分里', () => {
    const segs: [number, number, number][] = [[0, 1000, 300], [1000, 2000, 1000], [2000, 3000, 2900]]
    const got = samples(segs, 4, 100)
    expect(got[0]).toEqual([0, 100])
    expect(got.at(-1)).toEqual([2800, 2900])
    expect(got.every(([a, b]) => b - a === 100 && segs.some(([s, , p]) => a >= s && b <= p))).toBe(true)
    expect(samples([[0, 1000, 10]], 4, 100)).toEqual([[0, 10]])
    expect(samples([[0, 1000, 0]], 4, 100)).toEqual([])
  })
})

describe('浏览器接管', () => {
  it('内容一致才接管，否则留给浏览器', async () => {
    await serve(3 * MB)
    expect(await manager.takeover({ url: server.url, filename: '/Users/x/Downloads/报表.bin', size: 3 * MB, mime: 'application/octet-stream' })).toMatchObject({ accepted: true, id: expect.any(String) })
    await wait(() => store.query({ status: 'done' }).total === 1)
    expect(store.query({}).items[0]).toMatchObject({ name: '报表.bin', source: 'browser' })
    expect((await manager.takeover({ url: server.url, size: 5 })).reason).toBe('size')
    server.o.headers = { 'Content-Type': 'text/html' }
    expect((await manager.takeover({ url: server.url, mime: 'application/zip' })).reason).toBe('login')
    expect((await manager.takeover({ url: 'http://127.0.0.1:1/x' })).reason).toBe('unreachable')
    expect(store.query({}).total).toBe(1)
  })

  it('先确认再下：确认前不下载，确认后仍带着登录状态', async () => {
    await serve(2 * MB)
    const cookies = [{ name: 's', value: 'secret', domain: '127.0.0.1', path: '/' }]
    const r = await manager.takeover({ url: server.url, filename: '报表.bin', referrer: 'http://127.0.0.1/list', cookies }, true)
    expect(r).toMatchObject({ accepted: true, found: { type: 'file', name: '报表.bin', size: 2 * MB } })
    expect(store.query({}).total).toBe(0)
    server.requests.length = 0
    if (r.found?.type !== 'file') throw new Error('type')
    const { url, name, size, mime } = r.found
    const [t] = manager.add([{ url, kind: 'file', name, size, mime }])
    await wait(() => task(t.id).status === 'done')
    expect(task(t.id)).toMatchObject({ source: 'browser', pageUrl: 'http://127.0.0.1/list', name: '报表.bin' })
    expect(server.requests.every((q) => q.cookie === 's=secret')).toBe(true)
  })

  it('本机接口只认自家扩展', async () => {
    const got: string[] = []
    const b = (await startBridge({
      version: '1', takeoverEnabled: () => true, seen: () => {},
      takeover: async (r) => (got.push(r.url), { accepted: true }), page: async (r) => void got.push(r.url)
    }, [0]))!
    const call = (path: string, headers: Record<string, string>, body = '{}', method = 'POST'): Promise<number> =>
      new Promise((resolve, reject) => {
        const q = http.request({ port: b.port, host: '127.0.0.1', path, method, headers }, (s) => resolve(s.resume().statusCode!))
        q.on('error', reject).end(body)
      })
    const good = `chrome-extension://${EXTENSION_IDS[0]}`
    const payload = JSON.stringify({ url: 'https://a.com/x.zip' })
    expect(await call('/download', {}, payload)).toBe(403)
    expect(await call('/download', { Origin: 'https://evil.com' }, payload)).toBe(403)
    expect(await call('/download', { Origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }, payload)).toBe(403)
    expect(await call('/download', { Origin: good, Host: 'evil.com' }, payload)).toBe(403)
    expect(await call('/ping', { Origin: good }, '', 'GET')).toBe(405)
    expect(await call('/download', { Origin: good }, '{"url":"file:///etc/passwd"}')).toBe(400)
    expect(got).toEqual([])
    expect(await call('/download', { Origin: good }, payload)).toBe(200)
    expect(got).toEqual(['https://a.com/x.zip'])
    // 右键菜单可以送来磁力链接，但不能当成普通文件接管
    const magnet = JSON.stringify({ url: `magnet:?xt=urn:btih:${'AB'.repeat(20)}&dn=x` })
    expect(await call('/download', { Origin: good }, magnet)).toBe(400)
    expect(await call('/page', { Origin: good }, magnet)).toBe(200)
    const ping = async (page?: string): Promise<unknown> => (await fetch(`http://127.0.0.1:${b.port}/ping`, { method: 'POST', headers: { Origin: good }, body: JSON.stringify({ page }) })).json()
    expect(await ping('https://www.bilibili.com/video/BV1')).toMatchObject({ app: 'snowfall', video: true })
    expect(await ping('https://example.com/watch')).toMatchObject({ video: false })
    expect(await ping()).toMatchObject({ video: false })
    expect(got[1]).toContain('ab'.repeat(20))
    b.close()
  })
})

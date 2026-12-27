import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import http from 'node:http'
import net, { type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Settings, Task } from '../src/shared/types'
import { Connector } from '../src/main/engine/connector'
import { describeError } from '../src/main/engine/errors'
import { DIRECT_TIMEOUT, isLocalHost, matchesSite, ProxyRouter } from '../src/main/engine/proxy'
import { Manager } from '../src/main/manager'
import { Store } from '../src/main/store'
import { Tools } from '../src/main/tools'
import { TestServer } from './server'
import { noTorrents } from './swarm'

const MB = 1024 * 1024
/** 假代理：不管要去哪里，都接到测试服务器；seen 记录有哪些网站找过它 */
class FakeProxy {
  seen: string[] = []
  auth: (string | undefined)[] = []
  private server = http.createServer((q, s) => {
    this.seen.push(new URL(q.url!).host)
    this.auth.push(q.headers['proxy-authorization'])
    const up = http.request({ port: this.target, path: new URL(q.url!).pathname, headers: q.headers }, (r) => {
      s.writeHead(r.statusCode!, r.headers)
      r.pipe(s)
    })
    up.on('error', () => s.destroy())
    s.on('close', () => up.destroy())
    up.end()
  })
  constructor(private target: number) {
    this.server.on('connect', (q, socket) => {
      this.seen.push(q.url!)
      socket.on('error', () => {})
      socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
    })
  }
  async start(): Promise<this> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r))
    return this
  }
  get url(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
  }
  stop(): void {
    this.server.closeAllConnections()
    this.server.close()
  }
}
const freePort = async (): Promise<number> => {
  const s = net.createServer().listen(0, '127.0.0.1')
  await new Promise((r) => s.once('listening', r))
  const { port } = s.address() as AddressInfo
  await new Promise((r) => s.close(r))
  return port
}

let dir: string
let server: TestServer
let proxy: FakeProxy
let settings: Settings
let store: Store
let manager: Manager
let router: ProxyRouter
/** 直连不通、只有走代理才能到的地址 */
let blocked: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'snowfall-proxy-'))
  server = await new TestServer(3 * MB).start()
  proxy = await new FakeProxy(server.port).start()
  blocked = `http://127.0.0.1:${await freePort()}/file.bin`
  settings = {
    dir, sortIntoFolders: false, connections: 8, maxConcurrent: 2, speedLimit: 0, limitWhen: 'always', limitFrom: 0, limitTo: 0, proxyMode: 'custom', proxyUrl: proxy.url,
    proxyWhen: 'fallback', proxySites: '', directSites: '', torrentDirect: true, videoCodec: 'compat', cookiesFrom: '', browserTakeover: true, confirmTakeover: false,
    resumeOnLaunch: true, openAtLogin: false, notify: false, checkUpdates: false, notifiedVersion: '', theme: 'system'
  }
  // 测试服务器都在本机，这里把“本机地址一律直连”关掉
  router = new ProxyRouter(() => settings, async () => proxy.url, () => false)
  store = new Store(join(dir, 'test.db'))
  manager = new Manager({
    store, settings: () => settings, userAgent: 'test', router,
    torrents: noTorrents, tools: new Tools({ bundled: join(dir, 'none'), userDir: dir, nodePath: process.execPath }),
    trash: async () => {}, onChanged: () => {}, onLive: () => {}, onFinished: () => {}, onIdle: () => {}
  })
})
afterEach(async () => {
  await manager.close()
  store.close()
  server.stop()
  proxy.stop()
  await rm(dir, { recursive: true, force: true })
})
const finish = async (url: string): Promise<Task> => {
  const [t] = manager.add([{ url }])
  while (!/done|failed/.test(store.get(t.id)!.status)) await new Promise((r) => setTimeout(r, 15))
  return store.get(t.id)!
}
const same = async (t: Task): Promise<boolean> => createHash('sha256').update(await readFile(t.path!)).digest('hex') === server.sha()

describe('直连不通时才用代理', () => {
  it('能直连就完全不碰代理', async () => {
    const t = await finish(server.url)
    expect([t.status, t.proxied, proxy.seen.length]).toEqual(['done', 0, 0])
  })
  it('连不上时改走代理，并在记录里标出来', async () => {
    const t = await finish(blocked)
    expect([t.status, t.proxied]).toEqual(['done', 1])
    expect(await same(t)).toBe(true)
  })
  it('直连成功过的网站，之后断线也不会换到代理', async () => {
    server.stop()
    server = await new TestServer(6 * MB, { dropAfter: 300 * 1024, dropTimes: 12 }).start()
    const t = await finish(server.url)
    expect([t.status, t.proxied, proxy.seen.length]).toEqual(['done', 0, 0])
    expect(await same(t)).toBe(true)
    router.settled(blocked, null)
    expect(await router.route(blocked)).toEqual([null])
  })
  it('直连卡住不回应时，几秒内改走代理', async () => {
    const silent = net.createServer((s) => s.on('error', () => {})).listen(0, '127.0.0.1')
    await new Promise((r) => silent.once('listening', r))
    const c = new Connector(router)
    const begun = Date.now()
    const { res } = await c.open({ url: `https://127.0.0.1:${(silent.address() as AddressInfo).port}/x` })
    res.destroy()
    c.destroy()
    silent.close()
    expect(proxy.seen).toHaveLength(1)
    expect(Date.now() - begun).toBeLessThan(DIRECT_TIMEOUT + 1500)
  })
  it('两条路都不通时说清楚；代理恢复后能重新尝试', async () => {
    settings.proxyUrl = `http://127.0.0.1:${await freePort()}`
    const c = new Connector(router)
    const error = await c.open({ url: blocked }).catch((e) => e)
    expect(describeError(error)).toBe('无法直接连接（服务器或代理拒绝连接），通过代理连接也失败（服务器或代理拒绝连接）。请检查网络连接和代理设置。')
    settings.proxyUrl = proxy.url
    ;(await c.open({ url: blocked })).res.destroy()
    expect(c.proxied).toBe(true)
    c.destroy()
  })
  it('点名的网站不试直连；点名直连的网站绝不走代理', async () => {
    settings.proxySites = '127.0.0.1'
    expect(await finish(server.url)).toMatchObject({ status: 'done', proxied: 1 })
    settings = { ...settings, proxySites: '', directSites: '127.0.0.1' }
    router.forget()
    proxy.seen.length = 0
    const c = new Connector(router)
    await expect(c.open({ url: blocked })).rejects.toThrow()
    expect(proxy.seen).toEqual([])
    c.destroy()
  })
})

describe('其他方式', () => {
  it('总是用：全部走代理，名单里的除外', async () => {
    settings.proxyWhen = 'always'
    expect(await finish(server.url)).toMatchObject({ status: 'done', proxied: 1 })
    settings.directSites = '127.0.0.1'
    expect(await finish(server.url)).toMatchObject({ status: 'done', proxied: 0 })
  })
  it('只用于指定网站', async () => {
    settings = { ...settings, proxyWhen: 'listed', proxySites: 'example.com', directSites: 'a.example.com' }
    expect(await router.route('https://dl.example.com/1')).toEqual([proxy.url])
    expect(await router.route('https://a.example.com/1')).toEqual([proxy.url]) // 直连名单只在其他方式下显示和生效
    expect(await router.route('https://notexample.com/1')).toEqual([null])
  })
  it('不使用：填了什么都直连', async () => {
    settings = { ...settings, proxyMode: 'none', proxyWhen: 'always', proxySites: '127.0.0.1' }
    expect(await finish(server.url)).toMatchObject({ status: 'done', proxied: 0 })
    expect(proxy.seen).toEqual([])
  })
  it('跟随系统：系统没开代理就直连', async () => {
    settings = { ...settings, proxyMode: 'system', proxyWhen: 'always' }
    expect(await router.route('https://example.com/')).toEqual([proxy.url])
    const off = new ProxyRouter(() => settings, async () => null)
    expect(await off.route('https://example.com/')).toEqual([null])
  })
  it('代理的用户名和密码', async () => {
    settings.proxyWhen = 'always'
    settings.proxyUrl = proxy.url.replace('//', '//me%40x:p%3Aw@')
    await finish(server.url)
    expect(proxy.auth[0]).toBe('Basic ' + Buffer.from('me@x:p:w').toString('base64'))
  })
  it('SOCKS5 代理', async () => {
    let used = 0
    const socks = net.createServer((s) => {
      s.on('error', () => {})
      s.once('data', () => {
        s.write(Buffer.from([5, 0]))
        s.once('data', () => {
          used++
          s.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]))
          const up = net.connect(server.port, '127.0.0.1').on('error', () => s.destroy())
          s.pipe(up).pipe(s)
        })
      })
    }).listen(0, '127.0.0.1')
    await new Promise((r) => socks.once('listening', r))
    settings.proxyUrl = `socks5h://127.0.0.1:${(socks.address() as AddressInfo).port}`
    const t = await finish(blocked)
    socks.close()
    expect([t.status, t.proxied, used > 0]).toEqual(['done', 1, true])
  })
  it('下载途中关掉代理：立刻断开，从断点改为直连', async () => {
    server.stop()
    server = await new TestServer(4 * MB, { perConnection: 200 * 1024 }).start()
    proxy.stop()
    proxy = await new FakeProxy(server.port).start()
    settings = { ...settings, proxyWhen: 'always', proxyUrl: proxy.url }
    const [t] = manager.add([{ url: server.url }])
    while (proxy.seen.length < 2) await new Promise((r) => setTimeout(r, 15))
    await new Promise((r) => setTimeout(r, 400))
    settings = { ...settings, proxyMode: 'none' }
    await manager.reconnect()
    const used = proxy.seen.length
    expect(store.get(t.id)!.received).toBeGreaterThan(0)
    server.o.perConnection = undefined
    while (!/done|failed/.test(store.get(t.id)!.status)) await new Promise((r) => setTimeout(r, 15))
    expect(proxy.seen.length).toBe(used)
    expect(await same(store.get(t.id)!)).toBe(true)
  })
})

describe('网站名单', () => {
  it.each([
    ['example.com', 'example.com', true], ['a.b.example.com', 'example.com', true], ['notexample.com', 'example.com', false],
    ['www.example.com', 'foo.org，https://www.example.com/path?x=1', true], ['a.example.com', '*.example.com', true],
    ['cdn7.example.net', 'cdn*.example.net', true], ['EXAMPLE.com', 'foo\nexample.COM', true], ['example.com', '', false],
    ['example.com', ' , ;', false], ['192.168.1.9', '192.168.*', true], ['example.com', 'example.com:8080', true]
  ])('%s 对 %j → %s', (host, list, ok) => expect(matchesSite(host, list)).toBe(ok))
  it('本机和局域网默认直连', () => {
    expect(['localhost', '127.0.0.1', '192.168.1.2', '172.20.0.1', '[::1]', 'nas', 'nas.local'].every(isLocalHost)).toBe(true)
    expect(['example.com', '172.32.0.1', '11.0.0.1', '[2001:db8::1]', 'fd.example.com'].some(isLocalHost)).toBe(false)
  })
})

it('旧版数据库自动补上新的一列', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const file = join(dir, 'old.db')
  const old = new DatabaseSync(file)
  old.exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY, kind TEXT NOT NULL, url TEXT NOT NULL, pageUrl TEXT, name TEXT NOT NULL, dir TEXT NOT NULL,
    path TEXT, size INTEGER, received INTEGER NOT NULL, status TEXT NOT NULL, error TEXT, category TEXT NOT NULL,
    source TEXT NOT NULL, quality TEXT, createdAt INTEGER NOT NULL, finishedAt INTEGER, elapsedMs INTEGER NOT NULL, secret TEXT NOT NULL);
    INSERT INTO tasks VALUES ('1','file','http://x/',NULL,'a','/',NULL,1,1,'done',NULL,'other','manual',NULL,1,1,1,'{}')`)
  old.close()
  expect(existsSync(file)).toBe(true)
  const s = new Store(file)
  expect(s.get('1')).toMatchObject({ name: 'a', proxied: 0 })
  s.close()
})

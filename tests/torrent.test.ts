import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cleanMagnet, magnetHash, magnetName } from '../src/shared/magnet'
import { extractUrls } from '../src/shared/names'
import type { Live, Settings, Task } from '../src/shared/types'
import { ProxyRouter } from '../src/main/engine/proxy'
import { Manager } from '../src/main/manager'
import { Store } from '../src/main/store'
import { Tools } from '../src/main/tools'
import { Torrents } from '../src/main/torrents'
import DiskStore from '../src/torrent/store'
import { isReal, isTunnel } from '../src/torrent/net'
import type { SeedOptions } from './seeder'
import { Seeder, spawnWorker, Tracker } from './swarm'
import { TestServer } from './server'

const MB = 1024 * 1024
let dir: string
let store: Store
let manager: Manager
let settings: Settings
let tracker: Tracker
let seeders: Seeder[]
let live: Live[] = []
let workers: ReturnType<typeof spawnWorker>[]

const boot = (): void => {
  store = new Store(join(dir, 'test.db'))
  manager = new Manager({
    store, settings: () => settings, userAgent: 'test',
    tools: new Tools({ bundled: join(dir, 'none'), userDir: dir, nodePath: process.execPath }),
    torrents: new Torrents({
      dir: join(dir, 'torrents'), direct: () => false, loopback: true,
      spawn: () => {
        const w = spawnWorker()
        workers.push(w)
        return w
      }
    }),
    router: new ProxyRouter(() => settings, async () => null),
    trash: async () => {}, onChanged: () => {}, onFinished: () => {}, onIdle: () => {}, onLive: (l) => void (live = l)
  })
}
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'snowfall-bt-'))
  settings = {
    dir: join(dir, 'dl'), sortIntoFolders: false, connections: 8, maxConcurrent: 2, speedLimit: 0, limitWhen: 'always', limitFrom: 0, limitTo: 0, proxyMode: 'none', proxyUrl: '', proxyWhen: 'fallback', proxySites: '', directSites: '',
    torrentDirect: true, videoCodec: 'compat', cookiesFrom: '', browserTakeover: true, confirmTakeover: false, resumeOnLaunch: true, openAtLogin: false, notify: false, checkUpdates: false, notifiedVersion: '', theme: 'system'
  }
  live = []
  seeders = []
  workers = []
  tracker = await new Tracker().start()
  boot()
})
afterEach(async () => {
  await manager.close()
  store.close()
  tracker.stop()
  for (const s of seeders) s.stop()
  await rm(dir, { recursive: true, force: true })
})

const seed = async (files: [path: string, size: number][], o: Partial<SeedOptions> = {}): Promise<Seeder & { data: Map<string, string> }> => {
  const list = files.map(([path, size]) => ({ path, data: randomBytes(size) }))
  const s = new Seeder()
  seeders.push(s)
  await s.start({ name: o.name ?? '合集', files: list, tracker: tracker.url, dir: join(dir, `seed${seeders.length}`), ...o })
  return Object.assign(s, { data: new Map(list.map((f) => [f.path, createHash('sha256').update(f.data).digest('hex')])) })
}
const task = (id: string): Task => store.get(id)!
const wait = async (ok: () => boolean, ms = 25_000): Promise<void> => {
  const end = Date.now() + ms
  while (!ok()) {
    if (Date.now() > end) throw new Error('等待超时 ' + JSON.stringify([store.query({}).items.map((t) => [t.name, t.status, t.received, t.error]), live]))
    await new Promise((r) => setTimeout(r, 15))
  }
}
const finished = (id: string): Promise<void> => wait(() => {
  if (task(id).status === 'failed') throw new Error(task(id).error!)
  return task(id).status === 'done'
})
const sha = async (p: string): Promise<string> => createHash('sha256').update(await readFile(p)).digest('hex')
const inspect = async (url: string) => {
  const r = await manager.inspect(url)
  if (r.type !== 'torrent') throw new Error(r.type)
  return r
}

describe('磁力链接识别', () => {
  const hash = 'dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c'
  it('各种写法都整理成一样的', () => {
    expect(magnetHash(`magnet:?xt=urn:btih:${hash.toUpperCase()}`)).toBe(hash)
    expect(magnetHash(`magnet:?dn=x&xt=urn%3Abtih%3A${hash}&tr=a`)).toBe(hash)
    expect(magnetHash('magnet:?xt=urn:btih:3WBFL3G4PSSV7MF37AJSHWDQMLNR63I4')).toBe(hash) // base32
    expect(magnetHash('magnet:?xt=urn:btmh:1220caf1e1c30e81cb361b9ee167c4aa64228a7fa4fa9f6105232b28ad099f3a302e')).toBeNull()
    expect(magnetHash('magnet:?xt=urn:ed2k:354B15E68FB8F36D7CD88FF94116CDC1')).toBeNull()
    expect(magnetHash('https://a.com/?xt=urn:btih:' + hash)).toBeNull()
    const clean = cleanMagnet(`magnet:?dn=%E7%94%B5%E5%BD%B1+2020&amp;xt=urn:btih:${hash}&tr=udp%3A%2F%2Ft.org%3A80&tr=udp%3A%2F%2Ft.org%3A80&evil=1`)
    expect(clean).toBe(`magnet:?xt=urn:btih:${hash}&dn=%E7%94%B5%E5%BD%B1%202020&tr=udp%3A%2F%2Ft.org%3A80`)
    expect(magnetName(clean!)).toBe('电影 2020')
  })
  it('从文字里取出磁力链接和特征码', () => {
    expect(extractUrls(`下载：magnet:?xt=urn:btih:${hash}&dn=电影（2020）&tr=http://t.org/a 和 https://a.com/b.zip。`))
      .toEqual([`magnet:?xt=urn:btih:${hash}&dn=${encodeURIComponent('电影（2020）')}&tr=http%3A%2F%2Ft.org%2Fa`, 'https://a.com/b.zip'])
    expect(extractUrls(` ${hash.toUpperCase()}\n`)).toEqual([`magnet:?xt=urn:btih:${hash}`])
    expect(extractUrls(`校验值 ${hash}`)).toEqual([])
  })
})

describe('种子数据存储', () => {
  it('分块横跨多个文件；补齐用的空文件不占地方；文件很多也不会用光句柄', async () => {
    const sizes = [5, 0, 11, 7, ...Array.from({ length: 300 }, () => 3)]
    let offset = 0
    const files = sizes.map((length, i) => ({ length, offset: (offset += length) - length, pad: i === 2 }))
    const s = new DiskStore(16, { path: join(dir, 'store'), length: offset, files })
    const data = randomBytes(offset)
    data.fill(0, 5, 16)
    const chunks = Array.from({ length: Math.ceil(offset / 16) }, (_, i) => data.subarray(i * 16, (i + 1) * 16))
    await Promise.all(chunks.map((c, i) => new Promise<void>((r, j) => s.put(i, c, (e) => (e ? j(e) : r())))))
    const back = await Promise.all(chunks.map((_, i) => new Promise<Uint8Array>((r, j) => s.get(i, null, (e, b) => (e ? j(e) : r(b!))))))
    expect(Buffer.concat(back).equals(data)).toBe(true)
    expect(Buffer.from(await new Promise<Uint8Array>((r) => s.get(1, { offset: 3, length: 4 }, (_, b) => r(b!)))).equals(data.subarray(19, 23))).toBe(true)
    await s.finish()
    expect(existsSync(join(dir, 'store', '2'))).toBe(false)
    expect(await new Promise((r) => s.get(0, null, (e) => r(!!e)))).toBe(true)
  })
})

describe('BT 下载', () => {
  it('种子文件：下完即停止上传，断开所有连接，清理临时数据', async () => {
    const s = await seed([['影片.mkv', 6 * MB], ['字幕/中文.srt', 3000], ['空文件.txt', 0]])
    const url = await manager.readTorrent(s.torrent)
    const found = await inspect(url)
    expect(found).toMatchObject({ name: '合集', size: 6 * MB + 3000, duplicate: null })
    expect(found.files.map((f) => f.path)).toEqual(['影片.mkv', '字幕/中文.srt', '空文件.txt'])
    settings.sortIntoFolders = true
    const [t] = manager.add([{ url: found.url, name: found.name, size: found.size }])
    await finished(t.id)
    const d = task(t.id)
    expect(d).toMatchObject({ kind: 'torrent', name: '合集', category: 'video', path: join(settings.dir, 'Video', '合集'), size: 6 * MB + 3000, received: 6 * MB + 3000 })
    expect(await sha(join(d.path!, '影片.mkv'))).toBe(s.data.get('影片.mkv'))
    expect(await sha(join(d.path!, '字幕', '中文.srt'))).toBe(s.data.get('字幕/中文.srt'))
    expect((await readFile(join(d.path!, '空文件.txt'))).length).toBe(0)
    expect(await readdir(join(settings.dir, 'Video'))).toEqual(['合集'])
    // 告诉服务器已离开，对方也看到连接断开
    await wait(() => tracker.announces.some((a) => a.port !== s.port && a.event === 'stopped'))
    expect((await s.stats()).wires).toBe(0)
    expect(live).toEqual([])
  })

  it('磁力链接：先从其他用户那里取得信息，再下载', async () => {
    const s = await seed([['单个文件.zip', 3 * MB]], { name: '单个文件.zip' })
    const found = await inspect(`magnet:?xt=urn:btih:${s.hash}&tr=${encodeURIComponent(tracker.url)}`)
    expect(found).toMatchObject({ name: '单个文件.zip', size: 3 * MB })
    expect(tracker.announces.some((a) => a.port !== s.port && a.event === 'completed')).toBe(false) // 只取信息，不算下载
    const [t] = manager.add([{ url: found.url }])
    await finished(t.id)
    expect(task(t.id)).toMatchObject({ name: '单个文件.zip', category: 'archive', path: join(settings.dir, '单个文件.zip') })
    expect(await sha(task(t.id).path!)).toBe(s.data.get('单个文件.zip'))
  })

  it('不等信息查完就开始，也能下', async () => {
    const s = await seed([['a.bin', 2 * MB]], { name: 'a.bin' })
    const url = cleanMagnet(`magnet:?xt=urn:btih:${s.hash}&dn=before&tr=${encodeURIComponent(tracker.url)}`)!
    const looking = manager.inspect(url)
    const [t] = manager.add([{ url }])
    expect(t.name).toBe('before')
    await finished(t.id)
    expect(task(t.id).name).toBe('a.bin')
    expect((await looking).type).toBe('torrent')
  })

  it('只下载选中的文件', async () => {
    const s = await seed([['1.mp4', 2 * MB], ['2.mp4', 2 * MB + 77], ['3.mp4', 2 * MB]], { pieceLength: 256 * 1024 })
    const url = await manager.readTorrent(s.torrent)
    const [t] = manager.add([{ url, files: [1] }])
    await finished(t.id)
    expect(task(t.id)).toMatchObject({ name: '2.mp4', size: 2 * MB + 77, path: join(settings.dir, '2.mp4') })
    expect(await sha(task(t.id).path!)).toBe(s.data.get('2.mp4'))
    expect(await readdir(settings.dir)).toEqual(['2.mp4'])
    expect((await s.stats()).uploaded).toBeLessThan(3 * MB) // 没有顺带下载其他文件
    // 重新下载时沿用原来的选择，也不覆盖已有文件
    manager.restart(t.id)
    await wait(() => store.query({ status: 'done' }).total === 2)
    expect((await readdir(settings.dir)).sort()).toEqual(['2 (1).mp4', '2.mp4'])
  })

  it('暂停后从断点继续，已下载的部分不再重复下载', async () => {
    const s = await seed([['big.bin', 12 * MB]], { name: 'big.bin', upload: 4 * MB })
    const url = await manager.readTorrent(s.torrent)
    const [t] = manager.add([{ url }])
    await wait(() => task(t.id).status === 'running' && live.some((l) => l.received > 4 * MB))
    expect(live[0].segments.length).toBeGreaterThan(0)
    await manager.pause([t.id])
    const before = task(t.id).received
    expect(store.get(t.id)!.secret.pieces).toBeTruthy()
    // 顺便重启整个应用
    await manager.close()
    store.close()
    boot()
    s.setUpload(-1)
    manager.resume([t.id])
    await finished(t.id)
    expect(before).toBeGreaterThan(0)
    expect(await sha(task(t.id).path!)).toBe(s.data.get('big.bin'))
    expect((await s.stats()).uploaded).toBeLessThan(15 * MB)
  })

  it('BT 进程意外退出：自动重启、校验已有数据并接着下', async () => {
    const s = await seed([['big.bin', 12 * MB]], { name: 'big.bin', upload: 4 * MB })
    const [t] = manager.add([{ url: await manager.readTorrent(s.torrent) }])
    await wait(() => live.some((l) => l.received > 5 * MB))
    workers.at(-1)!.process.kill('SIGKILL')
    s.setUpload(-1)
    await finished(t.id)
    expect(workers.length).toBe(2)
    expect(await sha(task(t.id).path!)).toBe(s.data.get('big.bin'))
    expect((await s.stats()).uploaded).toBeLessThan(15 * MB)
  })

  it('遵守总限速；和普通下载同时进行时也不超过', async () => {
    settings.speedLimit = 2 * MB
    const s = await seed([['big.bin', 5 * MB]], { name: 'big.bin' })
    const url = await manager.readTorrent(s.torrent)
    const begun = Date.now()
    const [t] = manager.add([{ url }])
    await finished(t.id)
    const secs = (Date.now() - begun) / 1000
    expect(secs).toBeGreaterThan(1.7)
    expect(secs).toBeLessThan(6)
  })

  it('同一个种子不会重复加入；下载记录里能查到重复', async () => {
    const s = await seed([['big.bin', 8 * MB]], { name: 'big.bin', upload: 1 * MB })
    const url = await manager.readTorrent(s.torrent)
    const [t] = manager.add([{ url }])
    expect(() => manager.add([{ url: `magnet:?xt=urn:btih:${s.hash.toUpperCase()}` }])).toThrow('已在下载列表中')
    expect((await inspect(`magnet:?xt=urn:btih:${s.hash}`)).duplicate?.id).toBe(t.id)
    await wait(() => existsSync(join(settings.dir, `.snowfall-${t.id.slice(0, 8)}`)))
    await manager.remove([t.id], false)
    expect(await readdir(settings.dir)).toEqual([]) // 删除任务时清掉临时数据
  })

  it('恶意或损坏的种子', async () => {
    await expect(manager.readTorrent(Buffer.from('<html>not a torrent</html>'))).rejects.toThrow('种子文件无效')
    const s = (v: string | Buffer): Buffer => Buffer.concat([Buffer.from(`${Buffer.byteLength(v)}:`), Buffer.from(v)])
    const file = (path: string[], size: number): Buffer => Buffer.concat([Buffer.from(`d6:lengthi${size}e4:pathl`), ...path.map(s), Buffer.from('ee')])
    const torrent = (name: string | Buffer, files: Buffer[], pieces: number): Buffer =>
      Buffer.concat([Buffer.from('d4:infod5:filesl'), ...files, Buffer.from('e4:name'), s(name), Buffer.from('12:piece lengthi16384e6:pieces'), s(Buffer.alloc(20 * pieces)), Buffer.from('ee')])
    // 路径里的 .. 只是用来显示时去掉，存盘根本不用它
    const evil = await inspect(await manager.readTorrent(torrent('../../evil', [file(['..', '..', 'x.sh'], 10), file(['CON', 'a:b.txt'], 10)], 1)))
    expect(evil.name).toBe('_.._evil')
    expect(evil.files.map((f) => f.path)).toEqual(['x.sh', 'CON/a:b.txt'])
    await expect(manager.readTorrent(torrent('x', [file(['a'], 100_000)], 1))).rejects.toThrow('种子文件无效') // 分块数对不上
    const gbk = await inspect(await manager.readTorrent(torrent(Buffer.from([0xb5, 0xe7, 0xd3, 0xb0]), [file(['a'], 10), file(['b'], 1)], 1)))
    expect(gbk.name).toBe('电影')
    await expect(manager.inspect('magnet:?xt=urn:btmh:1220caf1e1c30e81cb361b9ee167c4aa64228a7fa4fa9f6105232b28ad099f3a302e')).rejects.toThrow('磁力链接无效')
  })

  it('恶意路径的种子下完后，文件都在保存位置里面', async () => {
    const s = await seed([['a/../../../逃逸.txt', 5000], ['CON.txt', 5000], ['con.txt', 5000]], { name: '正常名称' })
    const [t] = manager.add([{ url: await manager.readTorrent(s.torrent) }])
    await finished(t.id)
    const all = (await readdir(dir, { recursive: true })).filter((f) => f.endsWith('.txt') && !f.startsWith('seed'))
    expect(all.every((f) => f.startsWith(join('dl', '正常名称')))).toBe(true)
    expect(all.length).toBe(3)
  })

  it('网页上的种子链接直接打开；内容不对就按普通文件处理', async () => {
    const s = await seed([['a.bin', 1 * MB]], { name: 'a.bin' })
    const web = await new TestServer(0, { headers: { 'Content-Type': 'application/x-bittorrent', 'Content-Disposition': 'attachment; filename="a.torrent"' } }).start()
    web.data = Buffer.from(s.torrent)
    const found = await inspect(web.url)
    expect(found.name).toBe('a.bin')
    const r = await manager.takeover({ url: web.url, filename: 'a.torrent', referrer: 'https://site.example/list' }, true)
    expect(r.found).toMatchObject({ type: 'torrent', url: found.url })
    const [t] = manager.add([{ url: found.url }])
    await finished(t.id)
    expect(task(t.id)).toMatchObject({ source: 'browser', pageUrl: 'https://site.example/list' })
    web.data = Buffer.from('oops')
    expect((await manager.inspect(web.url)).type).toBe('file')
    web.stop()
  })

  it('校验总是失败的种子：停下并说明原因，不会一直重下', async () => {
    const s = await seed([['a.bin', 1 * MB]], { name: 'a.bin', broken: true })
    const [t] = manager.add([{ url: await manager.readTorrent(s.torrent) }])
    await wait(() => task(t.id).status === 'failed')
    expect(task(t.id).error).toContain('未通过校验')
    expect((await s.stats()).uploaded).toBeLessThan(2 * MB)
  })

  it('反复快速暂停和继续也不会出错', async () => {
    const s = await seed([['big.bin', 6 * MB]], { name: 'big.bin', upload: 4 * MB })
    const [t] = manager.add([{ url: await manager.readTorrent(s.torrent) }])
    for (const ms of [0, 5, 40, 0, 300, 1, 600]) {
      await new Promise((r) => setTimeout(r, ms))
      await manager.pause([t.id])
      expect(task(t.id).status).toBe('paused')
      manager.resume([t.id])
    }
    s.setUpload(-1)
    await finished(t.id)
    expect(await sha(task(t.id).path!)).toBe(s.data.get('big.bin'))
    expect((await s.stats()).uploaded).toBeLessThan(9 * MB)
  })

  it('保存失败后重试，不用重新下载', async () => {
    const s = await seed([['a.bin', 6 * MB], ['b.bin', 1 * MB]], { name: '资料', upload: 2 * MB })
    const [t] = manager.add([{ url: await manager.readTorrent(s.torrent) }])
    await wait(() => live.some((l) => l.received > 1 * MB))
    await chmod(settings.dir, 0o555) // 下载期间保存位置变成只读
    try {
      await wait(() => task(t.id).status === 'failed')
    } finally {
      await chmod(settings.dir, 0o755)
    }
    s.stop() // 没有来源了，只能用已经下好的数据
    manager.resume([t.id])
    await finished(t.id)
    expect(await sha(join(task(t.id).path!, 'a.bin'))).toBe(s.data.get('a.bin'))
    expect(await sha(join(task(t.id).path!, 'b.bin'))).toBe(s.data.get('b.bin'))
  })

  it('已有同名内容时换个名字，不覆盖', async () => {
    const s = await seed([['x/1.bin', 1 * MB], ['x/2.bin', 1 * MB]], { name: '资料' })
    const [t] = manager.add([{ url: await manager.readTorrent(s.torrent) }])
    // 抢先放一个同名文件，确认不会覆盖
    await mkdir(settings.dir, { recursive: true })
    await writeFile(join(settings.dir, '资料'), 'mine')
    await finished(t.id)
    expect(task(t.id).path).toBe(join(settings.dir, '资料 (1)'))
    expect(await readFile(join(settings.dir, '资料'), 'utf8')).toBe('mine')
    expect(await sha(join(task(t.id).path!, 'x', '2.bin'))).toBe(s.data.get('x/2.bin'))
  })
})

describe('识别代理软件的虚拟网卡', () => {
  const nic = (name: string, address: string, mac = 'a4:83:e7:00:00:01') => ({ name, address, mac, family: 'IPv4' as const, internal: false, netmask: '255.255.255.0', cidr: null })
  it('Mac 和 Windows 上常见的情况', () => {
    for (const a of [nic('utun1024', '198.18.0.1', '00:00:00:00:00:00'), nic('Meta', '198.18.0.1', '00:00:00:00:00:00'), nic('Clash', '10.0.0.1'), nic('本地连接', '172.19.0.1', '00:00:00:00:00:00'), nic('本地连接 2', '10.8.0.2', '00:ff:12:34:56:78')]) {
      expect([a.name, isTunnel(a), isReal(a)]).toEqual([a.name, true, false])
    }
    for (const a of [nic('en0', '10.9.1.2'), nic('WLAN', '192.168.1.5'), nic('以太网', '192.168.1.6'), nic('宽带连接', '100.70.1.2', '00:00:00:00:00:00'), nic('ppp0', '111.2.3.4', '00:00:00:00:00:00')]) {
      expect([a.name, isTunnel(a), isReal(a)]).toEqual([a.name, false, true])
    }
    for (const a of [nic('VMware Network Adapter VMnet8', '192.168.80.1', '00:50:56:c0:00:08'), nic('vEthernet (WSL)', '172.20.0.1', '00:15:5d:00:00:01'), nic('bridge100', '192.168.64.1'), nic('以太网', '169.254.3.4')]) {
      expect([a.name, isReal(a)]).toEqual([a.name, false])
    }
  })
})

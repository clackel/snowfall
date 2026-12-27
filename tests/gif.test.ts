import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import { ProxyRouter } from '../src/main/engine/proxy'
import { Manager } from '../src/main/manager'
import { Store, type TaskRow } from '../src/main/store'
import { Tools } from '../src/main/tools'
import { isAnimation, itemUrl, splitItem } from '../src/shared/names'
import type { AddRequest, Settings } from '../src/shared/types'
import { noTorrents } from './swarm'

// 用真正的组件转换真的视频。X 的域名经本机的代理指到本机文件，不联网
const bundled = join(__dirname, `../resources/bin/${process.platform}-${process.arch}`)
const ready = existsSync(join(bundled, 'yt-dlp'))
const ffmpeg = join(bundled, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
const run = promisify(execFile)

const GIF = 'http://video.twimg.com/tweet_video/a.mp4'
const page = (...src: string[]): string => `<html><head><title>动图</title></head><body>${src.map((s) => `<video src="${s}" type="video/mp4"></video>`).join('')}</body></html>`
const PAGES: Record<string, string> = {
  '/one': page(GIF),
  '/many': page(GIF, 'http://video.twimg.com/tweet_video/b.mp4'),
  '/mixed': page(GIF, 'http://site.test/plain.mp4')
}
let root: string
let cookies: Record<string, string | undefined> = {}
const site = http.createServer(async (q, s) => {
  const path = new URL(q.url!, 'http://x').pathname
  cookies[path] = q.headers.cookie
  if (PAGES[path]) return void s.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGES[path])
  const data = await readFile(join(root, path)).catch(() => null)
  if (!data) return void s.writeHead(404).end()
  const m = /bytes=(\d+)-(\d*)/.exec(q.headers.range ?? '')
  const a = m ? Number(m[1]) : 0
  const b = m?.[2] ? Math.min(Number(m[2]), data.length - 1) : data.length - 1
  s.writeHead(m ? 206 : 200, { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': b - a + 1, ...(m && { 'Content-Range': `bytes ${a}-${b}/${data.length}` }) })
  s.end(q.method === 'HEAD' ? undefined : data.subarray(a, b + 1))
})

let dir: string
let store: Store
let manager: Manager
beforeAll(async () => {
  if (!ready) return
  await new Promise<void>((r) => site.listen(0, '127.0.0.1', r))
  root = await mkdtemp(join(tmpdir(), 'snowfall-gifsite-'))
  await mkdir(join(root, 'tweet_video'))
  const clip = (size: string, rate: number, seconds: number, to: string): Promise<unknown> =>
    run(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', `testsrc=size=${size}:rate=${rate}:duration=${seconds}`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', join(root, to)])
  await Promise.all([clip('200x120', 25, 2, 'tweet_video/a.mp4'), clip('160x90', 60, 1, 'tweet_video/b.mp4'), clip('320x240', 10, 1, 'plain.mp4')])
})
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'snowfall-gif-'))
  cookies = {}
  const settings: Settings = {
    dir, sortIntoFolders: true, connections: 4, maxConcurrent: 2, speedLimit: 0, limitWhen: 'always', limitFrom: 0, limitTo: 0, proxyMode: 'custom', proxyUrl: `http://127.0.0.1:${(site.address() as AddressInfo)?.port}`,
    proxyWhen: 'always', proxySites: '', directSites: '', torrentDirect: true, videoCodec: 'compat', cookiesFrom: '', browserTakeover: true, confirmTakeover: false, resumeOnLaunch: true, openAtLogin: false, notify: false, checkUpdates: false, notifiedVersion: '', theme: 'system'
  }
  store = new Store(':memory:')
  manager = new Manager({
    store, settings: () => settings, userAgent: 'test', router: new ProxyRouter(() => settings, async () => null, () => false),
    torrents: noTorrents, tools: new Tools({ bundled, userDir: join(dir, 'user'), nodePath: process.execPath }),
    trash: async (p) => rm(p), onChanged: () => {}, onLive: () => {}, onFinished: () => {}, onIdle: () => {}
  })
  return async () => {
    await manager.close()
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
})
afterAll(async () => {
  site.close()
  if (root) await rm(root, { recursive: true, force: true })
})
const download = async (...items: AddRequest[]): Promise<TaskRow[]> => {
  const tasks = manager.add(items)
  while (tasks.some((t) => !/done|failed/.test(store.get(t.id)!.status))) await new Promise((r) => setTimeout(r, 30))
  const rows = tasks.map((t) => store.get(t.id)!)
  expect(rows.map((r) => r.error)).toEqual(rows.map(() => null))
  return rows
}
const about = async (file: string): Promise<string> => run(ffmpeg, ['-hide_banner', '-i', file]).then((r) => r.stderr, (e) => String(e.stderr))
/** 每一帧停留的时间，单位 1/100 秒 */
const delays = (gif: Buffer): number[] => {
  const out: number[] = []
  for (let i = gif.indexOf('21f904', 'hex'); i >= 0; i = gif.indexOf('21f904', i + 1, 'hex')) if (gif[i + 7] === 0) out.push(gif.readUInt16LE(i + 4))
  return out
}

it('认出 X 的动图地址，普通视频不算', () => {
  expect(isAnimation('https://video.twimg.com/tweet_video/HagTaDGbIAAM_0t.mp4')).toBe(true)
  expect(isAnimation('https://video.twimg.com/ext_tw_video/1/pu/vid/480x270/a.mp4?tag=12')).toBe(false)
  expect(isAnimation('https://a.com/?u=https://video.twimg.com/tweet_video/a.mp4')).toBe(false)
  expect(isAnimation(null)).toBe(false)
})
it('记下是网页里的第几个视频，不会重复叠加', () => {
  expect(splitItem('https://x.com/a/status/1')).toEqual(['https://x.com/a/status/1', null])
  expect(splitItem(itemUrl(itemUrl('https://x.com/a/status/1', 2), 13))).toEqual(['https://x.com/a/status/1', 13])
})

it.skipIf(!ready)('动图默认存为 GIF：时长、尺寸、循环都不变，放在图片的位置', async () => {
  const url = 'http://site.test/one'
  const found = await manager.inspect(url)
  expect(found).toMatchObject({ type: 'video', options: [{ id: 'gif' }, { id: 'mp4' }] })
  const [d] = await download({ url, kind: 'video', quality: 'gif' })
  expect([d.path, d.category]).toEqual([join(dir, '动图 (1).gif'), 'image'])
  const data = await readFile(d.path!)
  expect(d.size).toBe(data.length)
  expect(data.subarray(0, 6).toString()).toBe('GIF89a')
  expect(data.includes('NETSCAPE2.0\x03\x01\x00\x00', 0, 'latin1')).toBe(true) // 0 表示一直循环
  expect(delays(data)).toEqual(Array(50).fill(4))
  expect(await about(d.path!)).toMatch(/Duration: 00:00:02\.00[\s\S]*Video: gif.* 200x120/)
  expect((await readdir(dir)).filter((f) => f.startsWith('.snowfall'))).toEqual([])
})

it.skipIf(!ready)('也可以保留 MP4', async () => {
  const [d] = await download({ url: 'http://site.test/one', kind: 'video', quality: 'mp4' })
  expect([d.path, d.category]).toEqual([join(dir, 'Video', '动图 (1).mp4'), 'video'])
  expect((await readFile(d.path!)).equals(await readFile(join(root, 'tweet_video/a.mp4')))).toBe(true)
})

it.skipIf(!ready)('直接粘贴动图地址，或批量添加时没有选格式，也存为 GIF', async () => {
  expect(await manager.inspect(GIF)).toMatchObject({ type: 'video', site: 'video.twimg.com', options: [{ id: 'gif' }, { id: 'mp4' }] })
  const [d] = await download({ url: GIF })
  expect([d.name, d.category]).toEqual(['a.gif', 'image'])
})

it.skipIf(!ready)('一个网页里有几张动图：分别列出，各下各的，登录状态都带上', async () => {
  const url = 'http://site.test/many'
  manager.rememberPage({ url, cookies: [{ name: 'login', value: '1', domain: 'site.test', path: '/', hostOnly: true }] })
  const found = await manager.inspect(url)
  if (found.type !== 'playlist') throw new Error('没有识别成合集')
  expect(found.options.map((o) => o.id)).toEqual(['gif', 'mp4'])
  expect(found.entries.map((e) => e.url)).toEqual([itemUrl(url, 1), itemUrl(url, 2)])
  cookies = {}
  const rows = await download(...found.entries.map((e): AddRequest => ({ url: e.url, kind: 'video', name: e.title, quality: 'gif' })))
  expect(cookies['/many']).toBe('login=1')
  expect(await about(rows[0].path!)).toMatch(/ 200x120/)
  expect(await about(rows[1].path!)).toMatch(/Duration: 00:00:01\.00[\s\S]* 160x90/)
  // 60 帧超出了 GIF 的上限，降到 50 帧，快慢不变
  expect(delays(await readFile(rows[1].path!))).toEqual(Array(50).fill(2))
  expect(await manager.inspect(found.entries[1].url)).toMatchObject({ type: 'video', duplicate: { id: rows[1].id } })
})

it.skipIf(!ready)('动图和普通视频混在一起：普通视频不受影响', async () => {
  const found = await manager.inspect('http://site.test/mixed')
  if (found.type !== 'playlist') throw new Error('没有识别成合集')
  expect(found.options[0].id).toBe('best')
  const rows = await download(...found.entries.map((e): AddRequest => ({ url: e.url, kind: 'video', quality: 'best' })))
  expect(rows.map((r) => r.category)).toEqual(['image', 'video'])
  expect(await about(rows[1].path!)).toMatch(/Video: h264.* 320x240/)
})

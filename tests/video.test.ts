import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import type { Settings } from '../src/shared/types'
import { ProxyRouter } from '../src/main/engine/proxy'
import { Manager } from '../src/main/manager'
import { Store } from '../src/main/store'
import { Tools } from '../src/main/tools'
import { noTorrents } from './swarm'

// 用真正的解析组件，但网页、视频和代理都在本机，不联网。没跑过 npm run tools 时跳过
const bundled = join(__dirname, `../resources/bin/${process.platform}-${process.arch}`)
const ready = existsSync(join(bundled, 'yt-dlp'))

const video = randomBytes(3 << 20)
/** 网页里视频的地址 */
let media = '/v.mp4'
/** 视频只允许经代理访问，模拟“地址只认解析时的线路” */
let proxyOnly = false
let seen: string[] = []
const site = http.createServer((q, s) => {
  if (!q.url!.includes('v.mp4')) {
    s.writeHead(200, { 'Content-Type': 'text/html' })
    return void s.end(q.method === 'HEAD' ? '' : `<html><head><title>Demo</title></head><body><video src="${media}" type="video/mp4"></video></body></html>`)
  }
  if (proxyOnly && !q.headers['x-via']) return void s.writeHead(403).end()
  const m = /bytes=(\d+)-(\d*)/.exec(q.headers.range ?? '')
  const a = m ? Number(m[1]) : 0
  const b = m?.[2] ? Number(m[2]) : video.length - 1
  s.writeHead(m ? 206 : 200, {
    'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': b - a + 1,
    ...(m && { 'Content-Range': `bytes ${a}-${b}/${video.length}` })
  })
  s.end(q.method === 'HEAD' ? undefined : video.subarray(a, b + 1))
})
const proxy = http.createServer((q, s) => {
  const u = new URL(q.url!)
  seen.push(u.hostname + u.pathname)
  const up = http.request({ port: port(site), path: u.pathname, method: q.method, headers: { ...q.headers, 'x-via': '1' } }, (r) => {
    s.writeHead(r.statusCode!, r.headers)
    r.pipe(s)
  })
  up.on('error', () => s.destroy())
  up.end()
})
const port = (s: http.Server): number => (s.address() as AddressInfo).port
const listen = (s: http.Server): Promise<void> => new Promise((r) => s.listen(0, '127.0.0.1', r))

let dir: string
let blocked: string
let settings: Settings
let store: Store
let manager: Manager
beforeAll(async () => {
  await Promise.all([listen(site), listen(proxy)])
  const spare = http.createServer()
  await listen(spare)
  blocked = `http://127.0.0.1:${port(spare)}`
  spare.close()
  dir = await mkdtemp(join(tmpdir(), 'snowfall-video-'))
})
beforeEach(() => {
  seen = []
  media = '/v.mp4'
  proxyOnly = false
  settings = {
    dir, sortIntoFolders: false, connections: 4, maxConcurrent: 2, speedLimit: 0, limitWhen: 'always', limitFrom: 0, limitTo: 0, proxyMode: 'custom', proxyUrl: `http://127.0.0.1:${port(proxy)}`,
    proxyWhen: 'fallback', proxySites: '', directSites: '', torrentDirect: true, videoCodec: 'compat', cookiesFrom: '', browserTakeover: true, confirmTakeover: false,
    resumeOnLaunch: true, openAtLogin: false, notify: false, checkUpdates: false, notifiedVersion: '', theme: 'system'
  }
  store = new Store(':memory:')
  manager = new Manager({
    store, settings: () => settings, userAgent: 'test',
    router: new ProxyRouter(() => settings, async () => null, () => false),
    torrents: noTorrents, tools: new Tools({ bundled, userDir: dir, nodePath: process.execPath }),
    trash: async () => {}, onChanged: () => {}, onLive: () => {}, onFinished: () => {}, onIdle: () => {}
  })
})
afterAll(async () => {
  site.close()
  proxy.close()
  await rm(dir, { recursive: true, force: true })
})
const run = async (url: string): Promise<{ hint: boolean; proxied: number; via: string[] }> => {
  const found = await manager.inspect(url)
  if (found.type !== 'video') throw new Error('没有识别成视频')
  const [t] = manager.add([{ url, kind: 'video', quality: 'best' }])
  while (!/done|failed/.test(store.get(t.id)!.status)) await new Promise((r) => setTimeout(r, 30))
  const d = store.get(t.id)!
  expect(d.error).toBe(null)
  expect((await readFile(d.path!)).equals(video)).toBe(true)
  await manager.close()
  store.close()
  return { hint: found.proxied, proxied: d.proxied, via: [...new Set(seen)] }
}

it.skipIf(!ready)('能直连的视频：解析和下载都不碰代理', async () => {
  expect(await run(`http://127.0.0.1:${port(site)}/page`)).toEqual({ hint: false, proxied: 0, via: [] })
})
it.skipIf(!ready)('直连不通的视频网站：解析和下载都改走代理', async () => {
  const r = await run(`${blocked}/page`)
  expect(r).toMatchObject({ hint: true, proxied: 1 })
  expect(r.via).toContain('127.0.0.1/v.mp4')
})
it.skipIf(!ready)('网页走代理、视频能直连：视频省下代理流量', async () => {
  media = `http://127.0.0.1:${port(site)}/v.mp4`
  const r = await run(`${blocked}/page`)
  expect(r).toMatchObject({ hint: true, proxied: 0 })
})
it.skipIf(!ready)('视频地址只认解析时的线路：直连被拒后跟着走代理', async () => {
  media = `http://127.0.0.1:${port(site)}/v.mp4`
  proxyOnly = true
  expect(await run(`${blocked}/page`)).toMatchObject({ hint: true, proxied: 1 })
})
it.skipIf(!ready)('点名走代理的网站：视频在别的域名上也走代理', async () => {
  settings = { ...settings, proxyWhen: 'listed', proxySites: '127.0.0.1' }
  media = 'http://media.invalid/v.mp4'
  const r = await run(`http://127.0.0.1:${port(site)}/page`)
  expect(r).toMatchObject({ hint: true, proxied: 1 })
  expect(r.via).toContain('media.invalid/v.mp4')
})

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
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
import type { AddRequest, Settings } from '../src/shared/types'
import { noTorrents } from './swarm'

// 用真正的解析组件和一段真的视频；网页、视频、字幕都在本机，不联网
const bundled = join(__dirname, `../resources/bin/${process.platform}-${process.arch}`)
const ready = existsSync(join(bundled, 'yt-dlp'))
const ffmpeg = join(bundled, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
const run = promisify(execFile)

let dir: string
let root: string
let missing = false
/** 每个请求的来源网页 */
let referers: Record<string, string | undefined> = {}
const TYPE: Record<string, string> = { mp4: 'video/mp4', vtt: 'text/vtt', m3u8: 'application/vnd.apple.mpegurl', ts: 'video/mp2t' }
const page = `<html><head><title>演示视频</title></head><body><video src="/v.mp4" type="video/mp4">
  <track kind="subtitles" src="/zh.vtt" srclang="zh-Hans" label="中文"><track kind="subtitles" src="/en.vtt" srclang="en" label="English"></video></body></html>`
const site = http.createServer(async (q, s) => {
  const path = new URL(q.url!, 'http://x').pathname
  referers[path] = q.headers.referer
  if (path === '/page') return void s.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page)
  // 只有从正确的网页过来才给流媒体，和很多视频网站一样
  if (/\.(m3u8|ts)$/.test(path) && !q.headers.referer?.startsWith('http://site.test/')) return void s.writeHead(403).end()
  const data = missing && path === '/en.vtt' ? null : await readFile(join(root, path)).catch(() => null)
  if (!data) return void s.writeHead(404).end()
  const m = /bytes=(\d+)-(\d*)/.exec(q.headers.range ?? '')
  const a = m ? Number(m[1]) : 0
  const b = m?.[2] ? Math.min(Number(m[2]), data.length - 1) : data.length - 1
  s.writeHead(m ? 206 : 200, {
    'Content-Type': TYPE[path.split('.').pop()!], 'Accept-Ranges': 'bytes', 'Content-Length': b - a + 1, ...(m && { 'Content-Range': `bytes ${a}-${b}/${data.length}` })
  })
  s.end(q.method === 'HEAD' ? undefined : data.subarray(a, b + 1))
})
const at = (path: string): string => `http://127.0.0.1:${(site.address() as AddressInfo).port}${path}`

let settings: Settings
let store: Store
let manager: Manager
beforeAll(async () => {
  if (!ready) return
  await new Promise<void>((r) => site.listen(0, '127.0.0.1', r))
  root = await mkdtemp(join(tmpdir(), 'snowfall-site-'))
  const cue = (text: string): string => `WEBVTT\n\n00:00:00.200 --> 00:00:01.500\n${text}\n`
  await writeFile(join(root, 'zh.vtt'), cue('你好，雪'))
  await writeFile(join(root, 'en.vtt'), cue('Hello, snow'))
  await run(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=10:duration=2', '-f', 'lavfi', '-i', 'sine=duration=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', join(root, 'v.mp4')])
  await run(ffmpeg, ['-v', 'error', '-i', join(root, 'v.mp4'), '-c', 'copy', '-f', 'hls', '-hls_time', '1', '-hls_playlist_type', 'vod', join(root, 'live.m3u8')])
})
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'snowfall-sub-'))
  missing = false
  referers = {}
  settings = {
    dir, sortIntoFolders: false, connections: 4, maxConcurrent: 2, speedLimit: 0, limitWhen: 'always', limitFrom: 0, limitTo: 0, proxyMode: 'none', proxyUrl: '', proxyWhen: 'fallback', proxySites: '', directSites: '',
    torrentDirect: true, videoCodec: 'compat', cookiesFrom: '', browserTakeover: true, confirmTakeover: false, resumeOnLaunch: true, openAtLogin: false, notify: false, checkUpdates: false, notifiedVersion: '', theme: 'system'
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
const download = async (item: AddRequest): Promise<TaskRow> => {
  const [t] = manager.add([{ kind: 'video', quality: 'best', ...item }])
  while (!/done|failed/.test(store.get(t.id)!.status)) await new Promise((r) => setTimeout(r, 30))
  const d = store.get(t.id)!
  expect(d.error).toBe(null)
  return d
}
const files = async (): Promise<string[]> => (await readdir(dir)).filter((f) => f !== 'user').sort()
/** 视频里的各条轨道 */
const tracks = async (file: string): Promise<string> => run(ffmpeg, ['-hide_banner', '-i', file]).then((r) => r.stderr, (e) => String(e.stderr))

it.skipIf(!ready)('单独保存：和视频同名，删除视频时一并删除', async () => {
  const url = at('/page')
  const found = await manager.inspect(url)
  expect(found).toMatchObject({ type: 'video', title: '演示视频 (1)', subtitles: [{ id: 'zh-Hans', label: '简体中文', auto: false }, { id: 'en', label: '英语', auto: false }] })
  const d = await download({ url, subtitles: ['zh-Hans', 'en'] })
  expect(d.note).toBe(null)
  expect(await files()).toEqual(['演示视频 (1).en.srt', '演示视频 (1).mp4', '演示视频 (1).zh-Hans.srt'])
  expect(await readFile(join(dir, '演示视频 (1).zh-Hans.srt'), 'utf8')).toMatch(/00:00:00,200 --> 00:00:01,500\r?\n你好，雪/)
  await manager.remove([d.id], true)
  expect(await files()).toEqual([])
})

it.skipIf(!ready)('嵌入视频：成为单独的轨道并标明语言', async () => {
  const d = await download({ url: at('/page'), subtitles: ['zh-Hans', 'en'], embed: true })
  expect(await files()).toEqual(['演示视频 (1).mp4'])
  const info = await tracks(d.path!)
  expect(info).toMatch(/\(chi\): Subtitle: mov_text/)
  expect(info).toMatch(/\(eng\): Subtitle: mov_text/)
  expect(info).toMatch(/Video: h264/)
  expect(info).toMatch(/Audio: aac/)
})

it.skipIf(!ready)('有的字幕下载不了：视频照常完成，并留下说明', async () => {
  missing = true
  const d = await download({ url: at('/page'), subtitles: ['zh-Hans', 'en'] })
  expect(d.note).toBe('部分字幕未能下载')
  expect(await files()).toEqual(['演示视频 (1).mp4', '演示视频 (1).zh-Hans.srt'])
})

it.skipIf(!ready)('仅音频时不处理字幕', async () => {
  const d = await download({ url: at('/page'), quality: 'm4a', subtitles: ['en'] })
  expect([d.name, d.note]).toEqual(['演示视频 (1).m4a', null])
  expect(await files()).toEqual(['演示视频 (1).m4a'])
})

it.skipIf(!ready)('网页中发现的流媒体：带上来源网页下载，用网页标题命名', async () => {
  const url = at('/live.m3u8')
  await expect(manager.inspect(url)).rejects.toThrow()
  manager.rememberPage({ url, referrer: 'http://site.test/watch/1', title: '第 1 集：雪夜', userAgent: 'browser' })
  expect(await manager.inspect(url)).toMatchObject({ type: 'video', title: '第 1 集：雪夜' })
  const d = await download({ url })
  expect(d.name).toBe('第 1 集：雪夜.mp4')
  expect(d.pageUrl).toBe('http://site.test/watch/1')
  expect(await tracks(d.path!)).toMatch(/Duration: 00:00:02/)
  expect(referers['/live0.ts']).toBe('http://site.test/watch/1')
})

it.skipIf(!ready)('网页中发现的视频文件：用网页标题命名，扩展名不变', async () => {
  const url = at('/v.mp4')
  manager.rememberPage({ url, referrer: 'http://site.test/watch/2', title: '雪景' })
  expect(await manager.inspect(url)).toMatchObject({ type: 'file', name: '雪景.mp4' })
})

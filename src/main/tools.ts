import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { splitItem } from '@shared/names'
import type { Settings } from '@shared/types'
import type { Connector } from './engine/connector'
import { type Cookie, toNetscape } from './engine/cookies'
import { FatalError, StoppedError } from './engine/errors'
import { SegmentedDownload } from './engine/segmented'

export interface ToolsConfig {
  /** 随应用打包的组件目录 */
  bundled: string
  /** 用户数据目录：放更新后的 yt-dlp 和临时文件 */
  userDir: string
  /** 能当 Node 用的可执行文件；YouTube 解析需要跑一小段 JS */
  nodePath: string
}
export interface VideoFormat {
  format_id: string
  url?: string
  ext: string
  protocol?: string
  width?: number | null
  height?: number | null
  fps?: number | null
  tbr?: number | null
  vcodec?: string | null
  acodec?: string | null
  dynamic_range?: string | null
  filesize?: number | null
  filesize_approx?: number | null
  http_headers?: Record<string, string>
  cookies?: string | null
  downloader_options?: { http_chunk_size?: number }
  fragments?: unknown[]
  has_drm?: boolean | null
}
export interface VideoInfo extends VideoFormat {
  _type?: string
  id: string
  title: string
  extractor_key?: string
  webpage_url?: string
  uploader?: string | null
  thumbnail?: string | null
  duration?: number | null
  is_live?: boolean | null
  formats?: VideoFormat[]
  requested_formats?: VideoFormat[]
  requested_downloads?: VideoFormat[]
  entries?: { url?: string; webpage_url?: string; title?: string | null; duration?: number | null }[]
  subtitles?: Record<string, { ext?: string; name?: string }[]>
  automatic_captions?: VideoInfo['subtitles']
}
export interface YtdlpContext {
  settings: Settings
  proxy: string | null
  cookies?: Cookie[]
  /** 从网页中发现的媒体，要带上来源网页才能访问 */
  headers?: Record<string, string>
  signal?: AbortSignal
}

const run = promisify(execFile)
const win = process.platform === 'win32'
const BIN = win ? 'yt-dlp.exe' : 'yt-dlp_macos'
const CACHE_MS = 10 * 60_000
const UNREACHABLE = '无法连接到视频网站，请检查网络连接和代理设置。'
const REGION = '该视频在当前地区不可用。'
/** 直连解析出这类错误时，换代理再试一次有意义 */
export const worthProxy = (e: unknown): boolean => e instanceof FatalError && [UNREACHABLE, REGION].includes(e.message)

/** 要解析的网址，放在参数的最后 */
export function target(url: string, playlist = false): string[] {
  const [page, item] = splitItem(url)
  if (item && !playlist) return ['--yes-playlist', '--playlist-items', String(item), '--', page]
  return [playlist ? '--yes-playlist' : '--no-playlist', '--', page]
}
/** 只要网页里的某一个视频时，结果仍是合集的样子，把它取出来 */
function unwrap(json: string, url: string): VideoInfo {
  let info = JSON.parse(json) as VideoInfo | null | undefined
  if (info?._type === 'playlist' && splitItem(url)[1]) info = info.entries?.[0] as VideoInfo | undefined
  if (!info) throw new FatalError('未在该页面找到可下载的视频。')
  return info
}

export class Tools {
  private cache = new Map<string, { json: string; at: number }>()

  constructor(private cfg: ToolsConfig) {}

  get ffmpeg(): string {
    return join(this.cfg.bundled, win ? 'ffmpeg.exe' : 'ffmpeg')
  }
  private get updates(): string {
    return join(this.cfg.userDir, 'yt-dlp')
  }

  /** 内置版本和更新版本里较新的那个 */
  private current(): { version: string; path: string } {
    let best = { version: '', path: join(this.cfg.bundled, 'yt-dlp', BIN) }
    try {
      best.version = JSON.parse(readFileSync(join(this.cfg.bundled, 'versions.json'), 'utf8')).ytdlp
    } catch {
      /* 开发环境没跑过 npm run tools */
    }
    if (existsSync(this.updates)) {
      for (const v of readdirSync(this.updates)) {
        const path = join(this.updates, v, BIN)
        if (/^\d{4}\.\d+\.\d+/.test(v) && compareVersions(v, best.version) > 0 && existsSync(path)) best = { version: v, path }
      }
    }
    return best
  }
  get version(): string {
    return this.current().version
  }

  /** 首次运行时系统要扫描一遍组件（macOS 上可能十几秒），提前在后台做掉。 */
  warmUp(): void {
    execFile(this.current().path, ['--version'], { windowsHide: true }, () => {})
  }

  async ytdlp(args: string[], ctx: YtdlpContext, opts: { cwd?: string; onLine?: (l: string) => void } = {}): Promise<string> {
    const { path } = this.current()
    if (!existsSync(path)) throw new FatalError('缺少视频解析组件，请重新安装 Snowfall。')
    const base = [
      '--ignore-config', '--no-colors', '--encoding', 'utf-8', '--socket-timeout', '20', '--retries', '5',
      '--no-js-runtimes', '--js-runtimes', `node:${this.cfg.nodePath}`,
      '--ffmpeg-location', this.ffmpeg,
      '--proxy', ctx.proxy ?? ''
    ]
    for (const [k, v] of Object.entries(ctx.headers ?? {})) base.push('--add-headers', `${k}:${v}`)
    let jar: string | null = null
    if (ctx.cookies?.length) {
      jar = await this.temp(toNetscape(ctx.cookies))
      base.push('--cookies', jar)
    } else if (ctx.settings.cookiesFrom) base.push('--cookies-from-browser', ctx.settings.cookiesFrom)

    try {
      return await new Promise<string>((resolve, reject) => {
        const child = spawn(path, [...base, ...args], {
          cwd: opts.cwd,
          windowsHide: true,
          detached: !win, // 自成一个进程组，取消时能连同它启动的 ffmpeg 一起结束
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', PYTHONUTF8: '1' }
        })
        let out = ''
        let err = ''
        let tail = ''
        child.stdout.setEncoding('utf8').on('data', (d: string) => {
          if (!opts.onLine) return void (out += d)
          tail += d
          const lines = tail.split(/\r?\n/)
          tail = lines.pop()!
          lines.forEach(opts.onLine)
        })
        child.stderr.setEncoding('utf8').on('data', (d: string) => (err = (err + d).slice(-20_000)))
        const abort = (): void => killTree(child)
        if (ctx.signal?.aborted) abort()
        ctx.signal?.addEventListener('abort', abort, { once: true })
        child.on('error', reject)
        child.on('close', (code) => {
          ctx.signal?.removeEventListener('abort', abort)
          if (ctx.signal?.aborted) reject(new StoppedError('stopped'))
          else if (code === 0) resolve(out)
          else reject(new FatalError(explain(err)))
        })
      })
    } finally {
      if (jar) await rm(jar, { force: true })
    }
  }

  /** 解析页面。结果短时间内会复用，点“下载”时不用再等一遍。 */
  async parse(url: string, playlist: boolean, ctx: YtdlpContext): Promise<VideoInfo> {
    const json = await this.ytdlp(['-J', '--flat-playlist', ...target(url, playlist)], ctx)
    const info = unwrap(json, playlist ? splitItem(url)[0] : url)
    if (info._type !== 'playlist') this.remember(url, JSON.stringify(info))
    return info
  }

  /** 按清晰度选定具体格式，返回带真实地址的信息。 */
  async resolve(url: string, select: string[], ctx: YtdlpContext, fresh = false): Promise<VideoInfo> {
    const cached = this.cache.get(url)
    if (!fresh && cached && Date.now() - cached.at < CACHE_MS) {
      const file = await this.temp(cached.json)
      try {
        return JSON.parse(await this.ytdlp(['-J', ...select, '--load-info-json', file], ctx)) as VideoInfo
      } catch (e) {
        if (e instanceof StoppedError) throw e
        this.cache.delete(url)
      } finally {
        await rm(file, { force: true })
      }
    }
    const info = unwrap(await this.ytdlp(['-J', ...select, ...target(url)], ctx), url)
    if (info._type === 'playlist') throw new FatalError('该链接为合集，请在新建下载时勾选“下载整个合集或播放列表”。')
    return info
  }

  private remember(url: string, json: string): void {
    this.cache.set(url, { json, at: Date.now() })
    if (this.cache.size > 20) this.cache.delete(this.cache.keys().next().value!)
  }

  private async temp(content: string): Promise<string> {
    const dir = join(this.cfg.userDir, 'tmp')
    await mkdir(dir, { recursive: true })
    const file = join(dir, randomUUID())
    await writeFile(file, content, { mode: 0o600 })
    return file
  }

  async runFfmpeg(args: string[], signal: AbortSignal): Promise<void> {
    try {
      await run(this.ffmpeg, ['-nostdin', '-y', '-v', 'error', ...args], { signal, windowsHide: true, maxBuffer: 4 << 20 })
    } catch (e) {
      if (signal.aborted) throw new StoppedError('stopped')
      const detail = String((e as { stderr?: string }).stderr ?? '').trim().split('\n').pop()
      throw new FatalError(`视频处理失败：${detail || (e as Error).message}`)
    }
  }

  /** 视频网站经常改版，解析组件需要能单独更新。只认官方发布页，并校验 SHA-256。 */
  async update(connector: Connector): Promise<string> {
    const get = async (url: string): Promise<string> => {
      const { res } = await connector.open({ url, headers: { 'User-Agent': 'snowfall' } })
      if (res.statusCode !== 200) {
        res.destroy()
        throw new Error(`无法访问更新服务器（HTTP ${res.statusCode}），请稍后重试。`)
      }
      let s = ''
      for await (const c of res.setEncoding('utf8')) s += c
      return s
    }
    const repo = 'https://github.com/yt-dlp/yt-dlp/releases'
    const latest = JSON.parse(await get('https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest')).tag_name as string
    if (!/^\d{4}\.\d+\.\d+(\.\d+)?$/.test(latest)) throw new Error('更新服务器返回的版本信息无效，请稍后重试。')
    if (compareVersions(latest, this.version) <= 0) return latest

    const asset = win ? 'yt-dlp_win.zip' : 'yt-dlp_macos.zip'
    const sums = await get(`${repo}/download/${latest}/SHA2-256SUMS`)
    const expected = sums.split('\n').map((l) => l.trim().split(/\s+/)).find((p) => p[1] === asset)?.[0]
    if (!expected) throw new Error('未找到适用于当前系统的更新文件。')
    await mkdir(this.updates, { recursive: true })
    const zip = join(this.updates, `${latest}.zip`)
    const staging = join(this.updates, `${latest}.new`)
    try {
      await new SegmentedDownload({ url: `${repo}/download/${latest}/${asset}`, file: zip, connections: 8, connector }).run()
      const actual = createHash('sha256').update(await readFile(zip)).digest('hex')
      if (actual !== expected) throw new Error('更新文件校验失败，本次更新已取消。')
      await rm(staging, { recursive: true, force: true })
      await mkdir(staging, { recursive: true })
      await run(win ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : '/usr/bin/tar', ['-xf', zip, '-C', staging])
      await chmod(join(staging, BIN), 0o755)
      await run(join(staging, BIN), ['--version'], { windowsHide: true, timeout: 90_000 })
      await rm(join(this.updates, latest), { recursive: true, force: true })
      await rename(staging, join(this.updates, latest))
      for (const v of readdirSync(this.updates)) {
        if (v !== latest) await rm(join(this.updates, v), { recursive: true, force: true }).catch(() => {})
      }
      return latest
    } finally {
      await rm(zip, { force: true })
      await rm(staging, { recursive: true, force: true })
    }
  }
}

export function compareVersions(a: string, b: string): number {
  const x = a.split('.').map(Number)
  const y = b.split('.').map(Number)
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0)
    if (d) return d
  }
  return 0
}

function killTree(child: ChildProcess): void {
  if (!child.pid) return
  if (win) execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {})
  else {
    try {
      process.kill(-child.pid, 'SIGTERM')
    } catch {
      child.kill()
    }
  }
}

/** 把 yt-dlp 的英文报错翻译成用户能照着做的提示。 */
export function explain(stderr: string): string {
  const line = stderr.split('\n').filter((l) => l.startsWith('ERROR:')).pop() ?? stderr.trim().split('\n').pop() ?? ''
  const has = (re: RegExp): boolean => re.test(line)
  if (has(/DRM/i)) return '该视频受版权保护（DRM），无法下载。'
  if (has(/could not (find|copy).*cookies|decrypt|Operation not permitted.*Cookies/i))
    return '无法读取浏览器的登录状态，请使用浏览器扩展的“下载本页视频”功能。'
  if (has(/not a bot|cookies|log ?in|logged|sign in|account|members|premium|大会员|登录/i))
    return '该网站要求登录或验证身份，请在浏览器中打开该视频，并使用扩展的“下载本页视频”功能。'
  if (has(/Unsupported URL/i)) return '未在该页面找到可下载的视频。'
  if (has(/not available in your|geo|region|country/i)) return REGION
  if (has(/private|unavailable|removed|deleted|does not exist|HTTP Error 404/i)) return '该视频不存在、已删除或未公开。'
  if (has(/timed out|timeout|connection|resolve|proxy|unreachable|EOF occurred/i)) return UNREACHABLE
  const detail = line.replace(/^ERROR:\s*(\[[^\]]+\]\s*)?/, '').slice(0, 300)
  return detail ? `视频解析失败：${detail}` : '视频解析失败，请稍后重试。'
}

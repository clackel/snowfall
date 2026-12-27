import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { parseHash } from '@shared/hash'
import { categoryOf, folderFor, isBaiduShare, isStream, safeName, splitExt } from '@shared/names'
import { limitNow } from '@shared/time'
import type { Live, Phase, Settings } from '@shared/types'
import { Connector } from './engine/connector'
import { FatalError, isDiskError, isExpired, StoppedError } from './engine/errors'
import type { RateLimiter } from './engine/limiter'
import type { ProxyRouter } from './engine/proxy'
import { SegmentedDownload, type Snapshot } from './engine/segmented'
import { ensureSpace, exists, markDownloaded, PART, reservePath } from './files'
import { probe } from './probe'
import type { TaskRow } from './store'
import { iso, languageName } from './subtitles'
import type { Torrents } from './torrents'
import { target, type Tools, type VideoFormat, type VideoInfo, worthProxy, type YtdlpContext } from './tools'
import { matches } from './verify'
import { isAudioQuality, isDirect, parseFormatCookies, selectArgs, wantsGif } from './video'

export interface JobContext {
  settings: Settings
  connector: Connector
  limiter: RateLimiter
  tools: Tools
  torrents: Torrents
  userAgent: string
  router: Pick<ProxyRouter, 'pick' | 'settled'>
  /** 名称/大小等变化后存盘并通知界面 */
  update(row: TaskRow): void
  /** 只存盘（断点进度） */
  persist(row: TaskRow): void
  taken(path: string): boolean
}
export interface Job {
  run(): Promise<void>
  stop(): void
  live(): Live
}

/** 分享页本身不是文件；在浏览器里登录后得到的文件地址可以正常接管 */
export function refuseShare(url: string): void {
  if (isBaiduShare(url)) throw new FatalError('百度网盘的分享链接无法直接下载。请在已安装 Snowfall 扩展的浏览器中打开该链接，登录后点击“下载”，Snowfall 将自动接管。')
}

const EMPTY: Snapshot = { received: 0, total: null, speed: 0, connections: 0, resumable: true, segments: [] }

/** 临时文件改成正式名字；期间如果被别人占了名字就换一个，不覆盖。 */
export async function publish(row: TaskRow, from: string, ctx: JobContext): Promise<void> {
  if (await exists(row.path!)) await reservePath(row, row.name, ctx.taken)
  await rename(from, row.path!)
  row.name = row.path!.split(/[\\/]/).pop()!
  row.size = row.received = (await stat(row.path!)).size
  row.category = categoryOf(row.name)
  await markDownloaded(row.path!, row.pageUrl ?? row.url)
}

export class FileJob implements Job {
  private engine: SegmentedDownload | null = null
  private checking = false
  private stopper = new AbortController()

  constructor(private row: TaskRow, private ctx: JobContext) {}

  live(): Live {
    const s = this.engine?.snapshot() ?? { ...EMPTY, received: this.row.received, total: this.row.size }
    const total = s.total
    return {
      id: this.row.id,
      phase: this.checking ? 'checking' : this.engine && s.received ? 'downloading' : 'connecting',
      received: s.received, total, speed: s.speed, connections: s.connections, resumable: s.resumable, proxied: this.ctx.connector.proxied,
      segments: total ? s.segments.map((x) => x.map((n) => n / total) as [number, number, number]) : []
    }
  }
  stop(): void {
    this.stopper.abort()
    void this.engine?.stop()
  }

  async run(): Promise<void> {
    const { row, ctx } = this
    const headers = { 'User-Agent': ctx.userAgent, ...row.secret.headers }
    if (!row.secret.probed) {
      refuseShare(row.url) // 批量添加时没有逐个解析过
      const p = await probe(ctx.connector, { url: row.url, headers, cookies: row.secret.cookies, signal: this.stopper.signal })
      if (/text\/html/.test(p.mime) && !/\.html?$/i.test(new URL(row.url).pathname)) {
        throw new FatalError('该链接指向网页，不是可下载的文件。')
      }
      row.name = p.name
      row.size = p.size
      row.category = categoryOf(p.name)
      row.secret.mime = p.mime
      row.secret.probed = true
      if (row.secret.base && !row.path) row.dir = folderFor(row.secret.base, row.category)
    }
    await mkdir(row.dir, { recursive: true })
    if (!row.path) await reservePath(row, row.name, ctx.taken)
    row.name = row.path!.split(/[\\/]/).pop()!
    ctx.update(row)
    if (row.size) await ensureSpace(row.dir, row.size - row.received)
    if (this.stopper.signal.aborted) throw new StoppedError('stopped')

    const part = row.path + PART
    this.engine = new SegmentedDownload({
      url: row.url, headers, cookies: row.secret.cookies, file: part, mime: row.secret.mime,
      connections: ctx.settings.connections, connector: ctx.connector, limiter: ctx.limiter, state: row.secret.state,
      onState: (s) => {
        row.secret.state = s
        row.size = s.total
        row.received = s.segments.reduce((n, [a, , p]) => n + p - a, 0)
        ctx.persist(row)
      }
    })
    await this.engine.run().catch((e) => {
      if (!row.received || !isExpired(e)) throw e
      throw new FatalError('下载链接已失效，已下载的部分仍然保留。请在浏览器中重新点击下载，Snowfall 将从原进度继续。')
    })
    const hash = parseHash(row.secret.hash ?? '')
    if (hash) {
      this.checking = true
      // 不一致时也保留文件：有可能是校验值填错了，由用户决定去留
      row.verified = (await matches(part, hash, this.stopper.signal)) ? 'ok' : 'bad'
    }
    await publish(row, part, ctx)
  }
}

interface Subs {
  id: string
  file: string
}
interface Part {
  format: VideoFormat
  file: string
  engine: SegmentedDownload | null
  received: number
  total: number | null
}

/** 从网页中发现的媒体通常会检查来源网页；普通的视频页面则由解析组件自己决定 */
export function mediaHeaders(row: { url: string; pageUrl: string | null; secret: TaskRow['secret'] }): Record<string, string> | undefined {
  if (row.secret.title === undefined && !isStream(row.url)) return undefined
  return { ...(row.pageUrl && /^https?:/.test(row.pageUrl) ? { Referer: row.pageUrl } : {}), ...row.secret.headers }
}

/** GIF 每帧最短 2/100 秒，标得更短时播放器反而会放慢，所以最高 50 帧 */
const GIF_RATE = "fps='min(source_fps,50)'"

export const workDir = (row: { dir: string; id: string }): string => join(row.dir, `.snowfall-${row.id.slice(0, 8)}`)

export class VideoJob implements Job {
  private phase: Phase = 'connecting'
  private parts: Part[] = []
  private stopper = new AbortController()
  /** 走 yt-dlp 时的进度，按格式累计 */
  private ext = new Map<string, { received: number; total: number | null; speed: number }>()
  /** 下载视频文件用的连接；默认按网站各自选线路，必要时固定走代理 */
  private net: Connector
  private viaProxy = false

  constructor(private row: TaskRow, private ctx: JobContext) {
    this.net = ctx.connector
  }

  live(): Live {
    const base = { id: this.row.id, phase: this.phase, resumable: true, proxied: this.parts.length ? this.net.proxied : this.viaProxy }
    if (this.parts.length) {
      const snaps = this.parts.map((p) => p.engine?.snapshot() ?? EMPTY)
      const totals = this.parts.map((p, i) => snaps[i].total ?? p.total)
      const total = totals.every((t) => t !== null) ? totals.reduce((a, b) => a! + b!, 0) : null
      const segments: Live['segments'] = []
      let offset = 0
      if (total) {
        snaps.forEach((s, i) => {
          for (const [a, b, p] of s.segments) if (s.total) segments.push([(offset + a) / total, (offset + b) / total, (offset + p) / total])
          offset += totals[i]!
        })
      }
      return {
        ...base, total, segments,
        received: snaps.reduce((n, s) => n + s.received, 0),
        speed: snaps.reduce((n, s) => n + s.speed, 0),
        connections: snaps.reduce((n, s) => n + s.connections, 0)
      }
    }
    const all = [...this.ext.values()]
    const total = all.length && all.every((x) => x.total) ? all.reduce((n, x) => n + x.total!, 0) : this.row.size
    const received = all.reduce((n, x) => n + x.received, 0)
    return {
      ...base, received, total: total && total >= received ? total : null,
      speed: all.at(-1)?.speed ?? 0, connections: this.phase === 'downloading' ? this.ctx.settings.connections : 0, segments: []
    }
  }
  stop(): void {
    this.stopper.abort()
    for (const p of this.parts) void p.engine?.stop()
  }

  async run(): Promise<void> {
    try {
      await this.download()
    } finally {
      if (this.net !== this.ctx.connector) this.net.destroy()
    }
  }

  private async download(): Promise<void> {
    const { row, ctx } = this
    const { signal } = this.stopper
    const work = workDir(row)
    await mkdir(work, { recursive: true })
    const line = await ctx.router.pick(row.url)
    const y: YtdlpContext = { settings: ctx.settings, proxy: line.proxy, cookies: row.secret.cookies, headers: mediaHeaders(row), signal }

    let info: VideoInfo | null = null
    let output: string | null = null
    // 先用解析时拿到的地址，过期了就重新解析一次
    for (const fresh of [false, true]) {
      try {
        info = await this.resolve(y, fresh)
      } catch (e) {
        if (!line.backup || y.proxy || !worthProxy(e)) throw e
        y.proxy = line.backup
        info = await this.resolve(y, true)
        ctx.router.settled(row.url, y.proxy)
      }
      const formats = info.requested_formats ?? [info.requested_downloads?.[0]?.url ? info.requested_downloads[0] : info]
      if (!formats.every(isDirect)) break
      // 有的网站给出的地址只认解析时的线路，按网站选线路失败后就和解析走同一条
      const { proxy } = y
      if (proxy && (fresh || line.listed) && this.net === ctx.connector) this.net = new Connector({ route: async () => [proxy] })
      try {
        output = await this.direct(formats, work)
        break
      } catch (e) {
        if (signal.aborted || e instanceof StoppedError) throw new StoppedError('stopped')
        if (isDiskError(e) || /磁盘空间/.test((e as Error).message)) throw e
        this.parts = []
      }
    }
    // 切片流，或直链被拒：交给 yt-dlp，它对各网站的特殊情况处理得更全
    this.viaProxy = !!y.proxy
    output ??= await this.viaYtdlp(work, y)

    this.phase = 'merging'
    output = wantsGif(row.quality, info!) ? await this.toGif(output, work) : await this.convert(output, work)
    let subs = await this.subtitles(work, y)
    if (row.secret.embed && subs.length) {
      const whole = await this.embed(output, subs, work)
      if (whole) [output, subs] = [whole, []]
      else row.note = '字幕无法嵌入此视频，已单独保存'
    }
    const title = this.title(info!)
    row.name = `${title}.${output.split('.').pop()}`
    const { dir } = row
    try {
      // 有的“视频”其实只有声音，这时才知道该放进哪个文件夹
      if (row.secret.base) row.dir = folderFor(row.secret.base, categoryOf(row.name))
      await mkdir(row.dir, { recursive: true })
      await reservePath(row, row.name, ctx.taken)
      await publish(row, output, ctx)
      row.secret.extras = await this.placeSubtitles(subs).catch(() => {
        row.note = '字幕未能保存'
        return undefined
      })
    } catch (e) {
      row.dir = dir // 临时文件还在原来的位置，重试时要能找到
      throw e
    }
    await rm(work, { recursive: true, force: true })
  }

  private title(info: VideoInfo): string {
    return safeName(this.row.secret.title || info.title || 'video')
  }

  /** 下载所选的字幕，统一转成 SRT。字幕失败不影响视频，只留下说明 */
  private async subtitles(work: string, y: YtdlpContext): Promise<Subs[]> {
    const { row, ctx } = this
    const wanted = row.secret.subtitles ?? []
    row.note = null
    if (!wanted.length || isAudioQuality(row.quality)) return []
    this.phase = 'subtitles'
    try {
      await ctx.tools.ytdlp(
        [
          // -i：其中一种下载不了时，继续下载其余的
          '-i', '--skip-download', '--write-subs', '--write-auto-subs', '--sub-langs', wanted.join(','),
          '--sub-format', 'srt/vtt/ass/best', '--convert-subs', 'srt', '-o', 'subs.%(ext)s', ...target(row.url)
        ],
        y, { cwd: work }
      )
    } catch (e) {
      if (e instanceof StoppedError) throw e
    }
    const found: Subs[] = []
    for (const id of wanted) {
      const file = join(work, `subs.${id}.srt`)
      if (await exists(file)) found.push({ id, file })
    }
    if (found.length < wanted.length) row.note = found.length ? '部分字幕未能下载' : '字幕未能下载'
    return found
  }

  /** 字幕作为单独的轨道放进视频，不重新编码。放不进去返回 null */
  private async embed(file: string, subs: Subs[], work: string): Promise<string | null> {
    const ext = file.split('.').pop()!
    if (!/^(mp4|m4v|mov|mkv)$/.test(ext)) return null
    const mkv = ext === 'mkv'
    const out = join(work, `titled.${ext}`)
    this.phase = 'merging'
    try {
      await this.ctx.tools.runFfmpeg(
        [
          '-i', file, ...subs.flatMap((s) => ['-i', s.file]),
          '-map', '0:v', '-map', '0:a?', ...subs.flatMap((_, i) => ['-map', `${i + 1}:0`]),
          '-c', 'copy', '-c:s', mkv ? 'srt' : 'mov_text',
          ...subs.flatMap((s, i) => [`language=${iso(s.id)}`, `${mkv ? 'title' : 'handler_name'}=${languageName(s.id)}`].flatMap((v) => [`-metadata:s:s:${i}`, v])),
          ...(mkv ? [] : ['-movflags', '+faststart']), out
        ],
        this.stopper.signal
      )
      return out
    } catch (e) {
      if (e instanceof StoppedError) throw e
      return null
    }
  }

  /** 和视频同名，播放器会自动加载。返回实际保存的位置 */
  private async placeSubtitles(subs: Subs[]): Promise<string[] | undefined> {
    const { row } = this
    const placed: string[] = []
    for (const s of subs) {
      const stem = join(row.dir, `${splitExt(row.name)[0]}.${s.id}`)
      let to = `${stem}.srt`
      for (let i = 1; await exists(to); i++) to = `${stem} (${i}).srt`
      await rename(s.file, to)
      placed.push(to)
    }
    return placed.length ? placed : undefined
  }

  private async resolve(y: YtdlpContext, fresh: boolean): Promise<VideoInfo> {
    const { row, ctx } = this
    this.phase = 'connecting'
    const select = (id?: string): string[] => selectArgs(row.quality, ctx.settings.videoCodec, id)
    let info: VideoInfo
    try {
      info = await ctx.tools.resolve(row.url, select(row.secret.formatId), y, fresh)
    } catch (e) {
      if (e instanceof StoppedError || !row.secret.formatId) throw e
      // 之前选定的格式没了，重新选
      row.secret.formatId = undefined
      row.secret.parts = undefined
      info = await ctx.tools.resolve(row.url, select(), y, true)
    }
    if (info.is_live) throw new FatalError('暂不支持下载正在直播的内容，请在直播结束后重试。')
    row.secret.formatId = info.format_id
    const ext = isAudioQuality(row.quality) ? row.quality! : wantsGif(row.quality, info) ? 'gif' : info.ext === 'webm' ? 'mp4' : info.ext
    row.name = `${this.title(info)}.${ext}`
    row.category = categoryOf(row.name)
    ctx.update(row)
    return info
  }

  /** 音视频各自用多线程引擎下载 */
  private async direct(formats: VideoFormat[], work: string): Promise<string> {
    const { row, ctx } = this
    this.phase = 'downloading'
    const saved = (row.secret.parts ??= {})
    this.parts = formats.map((format) => ({
      format, engine: null, received: 0,
      total: format.filesize ?? null,
      file: join(work, `${safeName(format.format_id)}.${format.ext}`)
    }))
    const estimate = formats.reduce((n, f) => n + (f.filesize ?? f.filesize_approx ?? 0), 0)
    // 合并时要同时放得下分轨和成品
    await ensureSpace(row.dir, (formats.length > 1 ? estimate * 2 : estimate) - row.received)
    const results = await Promise.allSettled(
      this.parts.map(async (p, i) => {
        const key = p.format.format_id
        p.engine = new SegmentedDownload({
          url: p.format.url!, file: p.file, headers: p.format.http_headers,
          cookies: [...(row.secret.cookies ?? []), ...parseFormatCookies(p.format.cookies, p.format.url!)],
          connections: i === 0 ? ctx.settings.connections : Math.min(4, ctx.settings.connections),
          chunkSize: p.format.downloader_options?.http_chunk_size,
          mime: 'video/mp4', connector: this.net, limiter: ctx.limiter, state: saved[key],
          onState: (s) => {
            saved[key] = s
            row.received = Object.values(saved).reduce((n, st) => n + st.segments.reduce((m, [a, , b]) => m + b - a, 0), 0)
            const l = this.live()
            if (l.total) row.size = l.total
            ctx.persist(row)
          }
        })
        if (this.stopper.signal.aborted) throw new StoppedError('stopped')
        try {
          const total = await p.engine.run()
          // 暂停后继续时，已经下完的一路不用重来
          saved[key] = { total, segments: [[0, total, total]] }
          ctx.persist(row)
        } catch (e) {
          for (const other of this.parts) if (other !== p) void other.engine?.stop()
          throw e
        }
      })
    )
    const errors = results.flatMap((r) => (r.status === 'rejected' ? [r.reason] : []))
    if (errors.length) throw errors.find((e) => !(e instanceof StoppedError)) ?? errors[0]
    if (this.parts.length === 1) return this.parts[0].file

    this.phase = 'merging'
    const [video, audio] = this.parts
    const inputs = ['-i', video.file, '-i', audio.file, '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy']
    // hvc1 标签能让苹果系统的播放器认出 HEVC
    const tag = /^(hev1|hvc1|hevc)/.test(video.format.vcodec ?? '') ? ['-tag:v', 'hvc1'] : []
    const mp4 = join(work, 'merged.mp4')
    try {
      await ctx.tools.runFfmpeg([...inputs, ...tag, '-movflags', '+faststart', mp4], this.stopper.signal)
      return mp4
    } catch (e) {
      if (e instanceof StoppedError) throw e
      const mkv = join(work, 'merged.mkv') // 少数编码放不进 MP4
      await ctx.tools.runFfmpeg([...inputs, mkv], this.stopper.signal)
      return mkv
    }
  }

  private async viaYtdlp(work: string, y: YtdlpContext): Promise<string> {
    const { row, ctx } = this
    this.phase = 'downloading'
    this.ext.clear()
    const limit = limitNow(ctx.settings)
    await ctx.tools.ytdlp(
      [
        ...selectArgs(row.quality, ctx.settings.videoCodec, row.secret.formatId),
        '--no-mtime', '--newline', '--progress', '-N', String(ctx.settings.connections),
        ...(limit ? ['--limit-rate', String(limit)] : []),
        '--merge-output-format', 'mp4/mkv', '-o', 'media.%(ext)s',
        '--progress-template',
        'download:@@%(info.format_id)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s',
        ...target(row.url)
      ],
      y,
      {
        cwd: work,
        onLine: (line) => {
          if (/^\[(Merger|ffmpeg|Fixup)/.test(line)) this.phase = 'merging'
          if (!line.startsWith('@@')) return
          const [id, got, total, estimate, speed] = line.slice(2).split('|')
          const n = (s: string): number | null => (Number.isFinite(Number(s)) && s.trim() ? Number(s) : null)
          this.ext.set(id, { received: n(got) ?? 0, total: n(total) ?? n(estimate), speed: n(speed) ?? 0 })
        }
      }
    )
    const file = (await readdir(work)).find((f) => /^media\.[a-z0-9]+$/i.test(f) && !/\.(part|ytdl|temp)$/.test(f))
    if (!file) throw new FatalError('未找到已下载的文件，请重新下载。')
    return join(work, file)
  }

  /** GIF 最多 256 种颜色：先从全部画面里选出最合适的一组，再逐帧套用。分两遍做，长动图也不会占用大量内存 */
  private async toGif(file: string, work: string): Promise<string> {
    this.phase = 'converting'
    const [colors, out] = [join(work, 'colors.png'), join(work, 'animated.gif')]
    const { signal } = this.stopper
    await this.ctx.tools.runFfmpeg(['-i', file, '-vf', `${GIF_RATE},palettegen`, '-frames:v', '1', '-update', '1', colors], signal)
    await this.ctx.tools.runFfmpeg(['-i', file, '-i', colors, '-lavfi', `[0:v]${GIF_RATE}[v];[v][1:v]paletteuse=diff_mode=rectangle`, '-loop', '0', out], signal)
    return out
  }

  private async convert(file: string, work: string): Promise<string> {
    const { quality } = this.row
    const ext = file.split('.').pop()
    if (!isAudioQuality(quality)) {
      if (ext !== 'mkv' || file.endsWith('merged.mkv')) return file
      // yt-dlp 不确定编码时会保守地用 MKV，苹果自带播放器打不开；多数情况可以无损换成 MP4
      const mp4 = join(work, 'remuxed.mp4')
      try {
        await this.ctx.tools.runFfmpeg(['-i', file, '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy', '-movflags', '+faststart', mp4], this.stopper.signal)
        return mp4
      } catch (e) {
        if (e instanceof StoppedError) throw e
        return file
      }
    }
    if (ext === quality) return file
    const out = join(work, `audio.${quality}`)
    const { signal } = this.stopper
    if (quality === 'mp3') await this.ctx.tools.runFfmpeg(['-i', file, '-vn', '-c:a', 'libmp3lame', '-q:a', '0', out], signal)
    else {
      await this.ctx.tools
        .runFfmpeg(['-i', file, '-vn', '-c:a', 'copy', out], signal)
        .catch((e) => {
          if (e instanceof StoppedError) throw e
          return this.ctx.tools.runFfmpeg(['-i', file, '-vn', '-c:a', 'aac', '-b:a', '192k', out], signal)
        })
    }
    return out
  }
}

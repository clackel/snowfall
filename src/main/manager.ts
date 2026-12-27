import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { cleanMagnet, magnetHash, magnetName, magnetOf } from '@shared/magnet'
import { parseHash } from '@shared/hash'
import { categoryOf, folderFor, isAnimation, isStream, isVideoPage, itemUrl, mediaCategory, pickName, safeName, splitExt, splitItem } from '@shared/names'
import { limitNow } from '@shared/time'
import type { AddRequest, Inspection, Live, PopupState, Settings, Task } from '@shared/types'
import type { PageRequest, TakeoverRequest } from './bridge'
import { Connector, type OpenRequest } from './engine/connector'
import type { Cookie } from './engine/cookies'
import { describeError, FatalError, StoppedError } from './engine/errors'
import { RateLimiter } from './engine/limiter'
import type { ProxyRouter } from './engine/proxy'
import { exists, PART } from './files'
import { FileJob, type Job, type JobContext, mediaHeaders, refuseShare, VideoJob, workDir } from './jobs'
import { type Probe, probe } from './probe'
import { sameFile } from './same-file'
import { publicTask, type Store, type TaskRow } from './store'
import { listSubtitles } from './subtitles'
import type { TorrentMeta } from '../torrent/protocol'
import { type Tools, type VideoInfo, worthProxy } from './tools'
import { TorrentJob } from './torrent-job'
import type { Torrents } from './torrents'
import { matches } from './verify'
import { ANIMATED, PLAYLIST_OPTIONS, videoOptions } from './video'

export interface ManagerDeps {
  store: Store
  tools: Tools
  torrents: Torrents
  settings: () => Settings
  userAgent: string
  router: ProxyRouter
  /** 移到废纸篓/回收站 */
  trash: (path: string) => Promise<void>
  onChanged: () => void
  onLive: (live: Live[]) => void
  onFinished: (task: Task) => void
  /** 任务陆续完成后，已经没有正在下载和等待下载的 */
  onIdle: () => void
}
export interface AddOptions {
  source?: Task['source']
  pageUrl?: string | null
  headers?: Record<string, string>
  cookies?: Cookie[]
  title?: string
}
/** 扩展发来的登录状态和来源；title 只有从网页中发现的媒体才有 */
interface Page {
  cookies?: Cookie[]
  headers: Record<string, string>
  pageUrl: string | null
  title?: string
}

/** 每隔这么久看一次钟：定时的任务到点没有、限速时段变了没有。不用一次性的长计时器，电脑睡眠后它会不准 */
const TICK = 5000
const TAKEOVER_TIMEOUT = 8000
/** 核对是不是没下完的同一个文件，最多花这么久；超时就当成新的下载 */
const COMPARE_TIMEOUT = 5000
/** 打开新建窗口时，最多花这么久获取种子信息；开始下载后则会一直找 */
const MAGNET_TIMEOUT = 60_000
const MAX_TORRENT = 32 * 1024 * 1024

const isTorrent = (p: Probe): boolean => /x-bittorrent/i.test(p.mime) || /\.torrent$/i.test(p.name)
/** 去掉重名时自动加上的编号再比较 */
const sameName = (a: string, b: string): boolean => {
  const [x, y] = [a, b].map((s) => splitExt(s)).map(([stem, ext]) => (stem.replace(/ \(\d+\)$/, '') + ext).toLowerCase())
  return x === y
}
type TorrentFound = Extract<Inspection, { type: 'torrent' }>

export class Manager {
  /** 未完成的任务，按加入顺序 */
  private rows = new Map<string, TaskRow>()
  /** stopped 表示是我们让它停下的，此后报什么错都不算下载失败 */
  private jobs = new Map<string, { job: Job; done: Promise<void>; stopped?: boolean }>()
  private limiter = new RateLimiter()
  private timer: NodeJS.Timeout | null = null
  private closing = false
  /** 只放内存，供接下来的解析和下载使用 */
  private pages = new Map<string, Page>()
  private ticker = setInterval(() => this.pump(), TICK)
  /** 上次全部完成之后，又有任务完成了 */
  private finished = false

  constructor(private d: ManagerDeps) {
    for (const row of d.store.unfinished()) {
      if (row.status === 'running' || row.status === 'queued') {
        row.status = d.settings().resumeOnLaunch || row.startAt ? 'queued' : 'paused'
        d.store.save(row)
      }
      this.rows.set(row.id, row)
    }
    void d.torrents.prune(d.store.torrentUrls())
  }

  /** 正在下载的任务数。找不到来源的 BT 任务不算：它可能一直等下去，不该占着名额或让电脑不能休眠 */
  get activeCount(): number {
    return [...this.jobs.values()].filter((j) => !j.job.live().stalled).length
  }
  /** 有任务在等约定的时间 */
  get waiting(): boolean {
    return [...this.rows.values()].some((r) => r.status === 'queued' && r.startAt)
  }
  /** 还有正在下载或等待下载的任务 */
  get busy(): boolean {
    return this.activeCount > 0 || [...this.rows.values()].some((r) => r.status === 'queued')
  }
  private checkIdle(): void {
    if (!this.finished || this.busy || this.closing) return
    this.finished = false
    this.d.onIdle()
  }
  settingsChanged(): void {
    this.pump()
  }
  /** BT 在另一个进程里，没法共用限速器，按任务数量分配总速度 */
  private shareLimit(): void {
    const total = limitNow(this.d.settings())
    const torrents = [...this.jobs.keys()].filter((id) => this.rows.get(id)?.kind === 'torrent').length
    const part = this.jobs.size ? Math.round((total * torrents) / this.jobs.size) : 0
    const rest = total - part
    if (rest !== this.shared) this.limiter.setRate((this.shared = rest))
    this.d.torrents.setLimit(part)
  }
  private shared = -1
  /** 代理设置变了：断开正在下载的，按新设置从断点接着下。不能续传的不动，免得从头再来。 */
  async reconnect(): Promise<void> {
    this.d.router.forget()
    const rows = [...this.jobs].flatMap(([id, j]) => (j.job.live().resumable ? (this.rows.get(id) ?? []) : [])).filter((r) => r.kind !== 'torrent')
    for (const r of rows) r.status = 'queued'
    await this.halt(rows)
    this.pump()
  }

  // ── 新建 ──────────────────────────────────────────────────

  async inspect(url: string, playlist = false): Promise<Inspection> {
    if (/^magnet:/i.test(url)) return this.inspectMagnet(url)
    refuseShare(url)
    const duplicate = this.d.store.findByUrl(url)
    if (playlist || isVideoPage(url) || isStream(url) || isAnimation(url)) return this.inspectVideo(url, playlist, duplicate)
    const connector = new Connector(this.d.router)
    try {
      const page = this.pages.get(url)
      const req = { url, headers: { 'User-Agent': this.d.userAgent, ...page?.headers }, cookies: page?.cookies }
      const p = await probe(connector, req)
      const torrent = isTorrent(p) && (await this.openTorrent(connector, req, page ? (page.pageUrl ?? url) : url))
      if (torrent) return torrent
      if (isStream(url, p.mime)) return await this.inspectVideo(url, false, duplicate)
      if (/text\/html/.test(p.mime) && !/\.html?$/i.test(new URL(url).pathname)) {
        return await this.inspectVideo(url, false, duplicate) // 不认识的网页，也试着找找视频
      }
      const unfinished = await this.findUnfinished(connector, req, p)
      const name = page?.title ? safeName(page.title + splitExt(p.name)[1]) : p.name
      return { type: 'file', url, name, size: p.size, mime: p.mime, resumable: p.resumable, proxied: connector.proxied, duplicate, unfinished }
    } finally {
      connector.destroy()
    }
  }

  /** 停着没动、并且有断点可以接着下的文件 */
  private canContinue(r: TaskRow): boolean {
    return r.kind === 'file' && (r.status === 'paused' || r.status === 'failed') && r.received > 0 && !!r.secret.state && !this.jobs.has(r.id)
  }
  private async findUnfinished(connector: Connector, req: OpenRequest, p: Probe): Promise<Task | null> {
    if (!p.size || !p.resumable) return null
    const limit = AbortSignal.timeout(COMPARE_TIMEOUT)
    const signal = req.signal ? AbortSignal.any([req.signal, limit]) : limit
    const rows = [...this.rows.values()].filter((r) => this.canContinue(r) && r.secret.state!.total === p.size).sort((a, b) => b.received - a.received)
    for (const r of rows) if (await sameFile(connector, { ...req, signal }, r, p).catch(() => false)) return publicTask(r)
    return null
  }
  /** 换上新的链接和登录状态，从原来的进度接着下 */
  private continueWith(row: TaskRow, item: AddRequest, opts: AddOptions): Task {
    if (!this.canContinue(row)) return publicTask(row) // 确认之前已经自己继续了
    const page = this.pages.get(item.url)
    Object.assign(row, { url: item.url, pageUrl: opts.pageUrl ?? page?.pageUrl ?? row.pageUrl, status: 'queued', error: null, finishedAt: null, startAt: item.startAt ?? null })
    row.secret = {
      ...row.secret, headers: opts.headers ?? page?.headers, cookies: opts.cookies ?? page?.cookies, mime: item.mime ?? row.secret.mime, hash: item.hash ?? row.secret.hash,
      // 内容已经核对过；换了服务器后版本标记可能不同，留着会被当成文件已更新而从头下载
      state: { ...row.secret.state!, etag: undefined, lastModified: undefined }
    }
    this.d.store.save(row)
    this.d.onChanged()
    this.pump()
    return publicTask(row)
  }

  private async inspectMagnet(url: string): Promise<TorrentFound> {
    try {
      return this.torrentFound(await this.d.torrents.info(url, AbortSignal.timeout(MAGNET_TIMEOUT)))
    } catch (e) {
      if ((e as Error).name !== 'TimeoutError') throw e
      throw new FatalError('暂未获取到种子信息，可能当前没有可用的下载来源。您仍可开始下载，Snowfall 将在后台继续查找。')
    }
  }
  /** 本机的种子文件，返回对应的磁力链接 */
  async readTorrent(data: Uint8Array): Promise<string> {
    if (data.length > MAX_TORRENT) throw new FatalError('种子文件无效或已损坏，请重新获取。')
    return this.torrentFound(await this.d.torrents.read(data)).url
  }
  private torrentFound(meta: TorrentMeta): TorrentFound {
    const url = magnetOf(meta)
    return { type: 'torrent', url, name: safeName(meta.name), size: meta.size, files: meta.files, duplicate: this.d.store.findByUrl(url) }
  }
  /** 链接指向种子文件时，直接打开它，而不是把这个小文件存下来。内容不对就返回 null，按普通文件处理 */
  private async openTorrent(connector: Connector, req: OpenRequest, pageUrl: string): Promise<TorrentFound | null> {
    const { res } = await connector.open(req)
    const chunks: Buffer[] = []
    let size = 0
    for await (const c of res as AsyncIterable<Buffer>) {
      if ((size += c.length) > MAX_TORRENT) return null
      chunks.push(c)
    }
    const meta = await this.d.torrents.read(Buffer.concat(chunks)).catch(() => null)
    if (!meta) return null
    const found = this.torrentFound(meta)
    this.remember(found.url, { headers: {}, pageUrl })
    return found
  }

  private async inspectVideo(url: string, playlist: boolean, duplicate: Task | null): Promise<Inspection> {
    const settings = this.d.settings()
    const line = await this.d.router.pick(url)
    const page = this.pageOf(url)
    const headers = mediaHeaders({ url, pageUrl: page?.pageUrl ?? null, secret: { headers: page?.headers, title: page?.title } })
    const parse = (proxy: string | null): Promise<VideoInfo> =>
      this.d.tools.parse(url, playlist, { settings, proxy, headers, cookies: page?.cookies })
    let { proxy } = line
    const info = await parse(proxy).catch(async (e) => {
      if (!line.backup || !worthProxy(e)) throw e
      proxy = line.backup
      const result = await parse(proxy)
      this.d.router.settled(url, proxy)
      return result
    })
    const site = !info.extractor_key || /^(Generic|HTML5MediaEmbed)$/.test(info.extractor_key) ? new URL(page?.pageUrl ?? url).hostname : info.extractor_key
    if (info._type === 'playlist') {
      const links = (info.entries ?? []).map((e) => e.webpage_url ?? e.url)
      const entries = (info.entries ?? []).flatMap((e, i) => {
        const shared = links.indexOf(links[i]) !== links.lastIndexOf(links[i])
        const link = shared ? itemUrl(url, i + 1) : links[i]
        return link && /^https?:/.test(link)
          ? [{ url: link, title: e.title || `${info.title ?? '视频'} · 第 ${i + 1} 集`, duration: e.duration ?? null }]
          : []
      })
      if (!entries.length) throw new FatalError('未在该页面找到可下载的视频。')
      const options = info.entries!.every((e) => isAnimation(e.url)) ? ANIMATED : PLAYLIST_OPTIONS
      return { type: 'playlist', url, title: info.title ?? '合集', site, entries, options }
    }
    if (info.is_live) throw new FatalError('暂不支持下载正在直播的内容，请在直播结束后重试。')
    return {
      type: 'video', url, title: page?.title || info.title, site, uploader: info.uploader ?? null,
      thumbnail: info.thumbnail?.replace(/^http:/, 'https:') ?? null, duration: info.duration ?? null,
      options: videoOptions(info, settings.videoCodec), subtitles: listSubtitles(info), proxied: proxy !== null, duplicate
    }
  }

  add(items: AddRequest[], opts: AddOptions = {}): Task[] {
    const old = items.length === 1 && items[0].resume ? this.rows.get(items[0].resume) : undefined
    if (old) return [this.continueWith(old, items[0], opts)]
    const settings = this.d.settings()
    const now = Date.now()
    const busy = new Set([...this.rows.values()].flatMap((r) => magnetHash(r.url) ?? []))
    const fresh = items.filter((item) => {
      const hash = magnetHash(item.url)
      if (!hash) return true
      if (busy.has(hash)) return false
      busy.add(hash)
      return true
    })
    if (!fresh.length && items.length) throw new FatalError('该种子已在下载列表中，请在任务列表中查看。')
    const rows = fresh.map((item, i): TaskRow => {
      const page = this.pageOf(item.url)
      const kind = magnetHash(item.url) ? 'torrent' : (item.kind ?? (isVideoPage(item.url) || isStream(item.url) || isAnimation(item.url) ? 'video' : 'file'))
      const named = item.name ? safeName(item.name) : ''
      const name = named || (kind === 'video' ? item.url : kind === 'torrent' ? safeName(magnetName(item.url) ?? magnetHash(item.url)!) : pickName(item.url))
      const category = kind === 'video' ? mediaCategory(item.quality) : categoryOf(name)
      const base = settings.sortIntoFolders && !item.dir ? settings.dir : undefined
      return {
        id: randomUUID(), kind, url: item.url, pageUrl: opts.pageUrl ?? page?.pageUrl ?? null, name,
        dir: base ? folderFor(base, category) : item.dir || settings.dir,
        path: null, size: item.size ?? null, received: 0, status: 'queued', error: null, category,
        source: opts.source ?? (page ? 'browser' : 'manual'), quality: kind === 'video' ? (item.quality ?? 'best') : null,
        createdAt: now + i, finishedAt: null, elapsedMs: 0, proxied: 0,
        startAt: item.startAt && item.startAt > now ? item.startAt : null, rank: 0, verified: null, note: null,
        secret: {
          headers: opts.headers ?? page?.headers, cookies: opts.cookies ?? page?.cookies, mime: item.mime, base,
          // 已经探测过的直接开始，不用再问一遍
          probed: kind === 'file' && !!named && item.mime !== undefined,
          files: kind === 'torrent' ? item.files : undefined,
          hash: kind === 'file' ? item.hash : undefined,
          ...(kind === 'video' ? { subtitles: item.subtitles, embed: item.embed, title: opts.title ?? page?.title } : {})
        }
      }
    })
    this.d.store.saveAll(rows)
    for (const r of rows) this.rows.set(r.id, r)
    this.d.onChanged()
    this.pump()
    return rows.map(publicTask)
  }

  /**
   * 浏览器扩展请求接管下载。先用同样的登录状态试连一次，
   * 拿到的东西和浏览器看到的不一致就不接管，让浏览器自己下，保证不会弄丢下载。
   * confirm 为真时只返回文件信息，等用户确认后再由 add 加入，登录状态先记着。
   */
  async takeover(r: TakeoverRequest, confirm = false): Promise<{ accepted: boolean; reason?: string; found?: PopupState['found']; id?: string }> {
    const headers: Record<string, string> = { 'User-Agent': r.userAgent ?? this.d.userAgent }
    if (r.referrer) headers.Referer = r.referrer
    const connector = new Connector(this.d.router)
    try {
      const req = { url: r.url, headers, cookies: r.cookies, signal: AbortSignal.timeout(TAKEOVER_TIMEOUT) }
      const p = await probe(connector, req)
      if (/text\/html/.test(p.mime) && !/text\/html/.test(r.mime ?? '')) return { accepted: false, reason: 'login' }
      if (r.size && r.size > 0 && p.size !== null && p.size !== r.size) return { accepted: false, reason: 'size' }
      const name = r.filename ? r.filename.split(/[\\/]/).pop()! : p.name
      const torrent = isTorrent({ ...p, name }) && (await this.openTorrent(connector, req, r.referrer ?? r.url))
      if (torrent) {
        // 已经在下的种子也弹出窗口，由窗口提示重复
        if (confirm || torrent.duplicate) return { accepted: true, found: torrent }
        const [task] = this.add([{ url: torrent.url, name: torrent.name, size: torrent.size }], { source: 'browser', pageUrl: r.referrer ?? r.url })
        return { accepted: true, id: task.id }
      }
      const unfinished = await this.findUnfinished(connector, req, p)
      if (confirm) {
        this.remember(r.url, { cookies: r.cookies, headers, pageUrl: r.referrer ?? null })
        return {
          accepted: true,
          found: {
            type: 'file', url: r.url, name: safeName(name), size: p.size, mime: p.mime, resumable: p.resumable,
            proxied: connector.proxied, duplicate: this.d.store.findByUrl(r.url), unfinished
          }
        }
      }
      // 不经确认时更谨慎一些，名字也要对得上
      const resume = unfinished && sameName(unfinished.name, safeName(name)) ? unfinished.id : undefined
      const [task] = this.add([{ url: r.url, kind: 'file', name, size: p.size, mime: p.mime, resume }], {
        source: 'browser', pageUrl: r.referrer ?? null, headers, cookies: r.cookies
      })
      return { accepted: true, id: task.id }
    } catch {
      return { accepted: false, reason: 'unreachable' }
    } finally {
      connector.destroy()
    }
  }

  rememberPage(p: PageRequest): void {
    const headers: Record<string, string> = {}
    if (p.userAgent) headers['User-Agent'] = p.userAgent
    if (p.referrer) headers.Referer = p.referrer
    this.remember(cleanMagnet(p.url) ?? p.url, { cookies: p.cookies, headers, pageUrl: p.referrer ?? null, title: p.title })
  }
  private pageOf(url: string): Page | undefined {
    return this.pages.get(url) ?? this.pages.get(splitItem(url)[0])
  }
  private remember(url: string, page: Page): void {
    this.pages.delete(url)
    this.pages.set(url, page)
    if (this.pages.size > 50) this.pages.delete(this.pages.keys().next().value!)
  }

  // ── 控制 ──────────────────────────────────────────────────

  private pick(ids: string[] | 'all'): TaskRow[] {
    return ids === 'all' ? [...this.rows.values()] : ids.flatMap((id) => this.rows.get(id) ?? [])
  }

  async pause(ids: string[] | 'all'): Promise<void> {
    const rows = this.pick(ids).filter((r) => r.status === 'running' || r.status === 'queued')
    for (const r of rows) r.status = 'paused'
    this.finished = false // 是用户让它停下的，不算全部完成
    this.d.store.saveAll(rows)
    this.d.onChanged()
    await this.halt(rows)
    this.pump()
  }

  resume(ids: string[] | 'all'): void {
    const rows = this.pick(ids).filter((r) => r.status === 'paused' || (r.status === 'failed' && ids !== 'all'))
    for (const r of rows) Object.assign(r, { status: 'queued', error: null, finishedAt: null, startAt: null })
    this.d.store.saveAll(rows)
    this.d.onChanged()
    this.pump()
  }

  /** 提到队伍最前面，有空位就先下；定时的不再等待 */
  prioritize(ids: string[]): void {
    const rows = this.pick(ids).filter((r) => r.status === 'queued')
    const top = Math.max(0, ...[...this.rows.values()].map((r) => r.rank))
    rows.forEach((r, i) => Object.assign(r, { startAt: null, rank: top + rows.length - i }))
    this.d.store.saveAll(rows)
    this.d.onChanged()
    this.pump()
  }

  /** 核对已完成的文件 */
  async verify(id: string, text: string): Promise<'ok' | 'bad'> {
    const row = this.d.store.get(id)
    const hash = parseHash(text)
    if (!hash) throw new FatalError('校验值无效，请粘贴完整的 MD5、SHA-1、SHA-256 或 SHA-512 校验值。')
    if (!row?.path || row.status !== 'done' || !(await exists(row.path))) throw new FatalError('未找到该文件，可能已被移动或删除。')
    row.verified = (await matches(row.path, hash)) ? 'ok' : 'bad'
    row.secret.hash = hash.value
    if (this.d.store.get(id)) this.d.store.save(row) // 核对期间可能已经被删除
    this.d.onChanged()
    return row.verified
  }

  /** 已完成的重新下载一份 */
  restart(id: string): void {
    if (this.rows.has(id)) return this.resume([id])
    const old = this.d.store.get(id)
    if (old) this.add([{ url: old.url, kind: old.kind, name: old.kind === 'torrent' ? old.name : undefined, dir: old.dir, quality: old.quality ?? undefined, files: old.secret.files, hash: old.secret.hash, subtitles: old.secret.subtitles, embed: old.secret.embed }], { pageUrl: old.pageUrl, title: old.secret.title })
  }

  async remove(ids: string[], withFiles: boolean): Promise<void> {
    const active = this.pick(ids)
    for (const r of active) r.status = 'paused'
    await this.halt(active)
    const finished = withFiles ? ids.flatMap((id) => (this.rows.has(id) ? [] : (this.d.store.get(id) ?? []))) : []
    for (const r of active) this.rows.delete(r.id)
    this.d.store.remove(ids)
    this.d.onChanged()
    this.pump()
    await Promise.all([
      // 没下完的临时文件没有保留价值，直接清掉
      ...active.map(async (r) => {
        if (r.path && r.kind === 'file') await rm(r.path + PART, { force: true }).catch(() => {})
        if (r.kind !== 'file') await rm(workDir(r), { recursive: true, force: true }).catch(() => {})
      }),
      ...finished.flatMap((r) => [r.path, ...(r.secret.extras ?? [])]).map((p) => (p ? this.d.trash(p).catch(() => {}) : undefined))
    ])
  }

  clearHistory(): void {
    this.d.store.remove(this.d.store.finishedIds())
    this.d.onChanged()
  }

  async close(): Promise<void> {
    this.closing = true
    await this.halt([...this.rows.values()])
    if (this.timer) clearInterval(this.timer)
    clearInterval(this.ticker)
    this.d.torrents.close()
  }

  private async halt(rows: TaskRow[]): Promise<void> {
    await Promise.all(
      rows.map((r) => {
        const j = this.jobs.get(r.id)
        if (!j) return
        j.stopped = true
        j.job.stop()
        return j.done
      })
    )
  }

  // ── 调度 ──────────────────────────────────────────────────

  pump(): void {
    if (this.closing) return
    const now = Date.now()
    const queue = [...this.rows.values()].filter((r) => r.status === 'queued' && !this.jobs.has(r.id) && !(r.startAt && r.startAt > now))
    for (const row of queue.sort((a, b) => b.rank - a.rank)) {
      if (this.activeCount >= this.d.settings().maxConcurrent) break
      this.start(row)
    }
    this.shareLimit()
    if (this.jobs.size && !this.timer) {
      let active = this.activeCount
      this.timer = setInterval(() => {
        this.d.onLive([...this.jobs.values()].map((j) => j.job.live()))
        if (active === (active = this.activeCount)) return
        this.d.onChanged()
        this.pump()
        this.checkIdle()
      }, 500)
    } else if (!this.jobs.size && this.timer) {
      clearInterval(this.timer)
      this.timer = null
      this.d.onLive([])
    }
  }

  private start(row: TaskRow): void {
    const { d } = this
    const connector = new Connector(d.router)
    const ctx: JobContext = {
      settings: { ...d.settings() }, connector, limiter: this.limiter, tools: d.tools, torrents: d.torrents, userAgent: d.userAgent, router: d.router,
      update: (r) => {
        d.store.save(r)
        d.onChanged()
      },
      persist: (r) => {
        if (job.live().proxied) r.proxied = 1
        d.store.save(r)
      },
      taken: (p) => [...this.rows.values()].some((r) => r.path?.toLowerCase() === p.toLowerCase())
    }
    const job: Job = new { file: FileJob, video: VideoJob, torrent: TorrentJob }[row.kind](row, ctx)
    const begun = Date.now()
    Object.assign(row, { status: 'running', startAt: null, rank: 0 })
    d.store.save(row)
    const done = job
      .run()
      .then(
        () => {
          row.status = 'done'
          row.finishedAt = Date.now()
          row.error = null
          const { files, hash, subtitles, embed, title, extras } = row.secret
          row.secret = { files, hash, subtitles, embed, title, extras } // 登录信息和断点都不再需要
          this.rows.delete(row.id)
        },
        (e) => {
          if (e instanceof StoppedError || this.jobs.get(row.id)?.stopped || row.status !== 'running') return
          row.status = 'failed'
          row.error = describeError(e)
          row.finishedAt = Date.now()
        }
      )
      .then(() => {
        row.elapsedMs += Date.now() - begun
        if (job.live().proxied) row.proxied = 1
        connector.destroy()
        this.jobs.delete(row.id)
        d.store.save(row)
        const over = row.status === 'done' || row.status === 'failed'
        if (over) d.onFinished(publicTask(row))
        d.onChanged()
        this.pump()
        if (!over) return
        this.finished = true
        this.checkIdle()
      })
    this.jobs.set(row.id, { job, done })
    d.onChanged()
  }
}

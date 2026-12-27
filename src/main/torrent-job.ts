import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { magnetHash } from '@shared/magnet'
import { folderFor, mainCategory, safeName, splitExt } from '@shared/names'
import type { Live } from '@shared/types'
import type { TorrentFile, TorrentMeta, TorrentProgress } from '../torrent/protocol'
import { FatalError, StoppedError } from './engine/errors'
import { ensureSpace, exists, markDownloaded, reservePath } from './files'
import { type Job, type JobContext, publish, workDir } from './jobs'
import type { TaskRow } from './store'

export const chosenFiles = (meta: { files: TorrentFile[] }, files?: number[]): TorrentFile[] =>
  files ? meta.files.filter((f) => files.includes(f.index)) : meta.files

/** 只下一个文件就用文件名，否则用种子名 */
export function torrentTitle(meta: TorrentMeta, chosen: TorrentFile[]): string {
  return safeName(chosen.length === 1 ? chosen[0].path.split('/').pop()! : meta.name)
}
export class TorrentJob implements Job {
  private state: TorrentProgress | null = null
  private moving = false
  private stopper = new AbortController()

  constructor(private row: TaskRow, private ctx: JobContext) {}

  live(): Live {
    const s = this.state
    return {
      id: this.row.id, phase: this.moving ? 'merging' : (s?.phase ?? 'connecting'), received: s?.received ?? this.row.received, total: this.row.size,
      speed: s?.speed ?? 0, connections: s?.connections ?? 0, segments: s?.segments ?? [], upload: s?.upload ?? 0, stalled: !!s?.stalled && !this.moving,
      resumable: true, proxied: false
    }
  }
  stop(): void {
    this.stopper.abort()
  }

  async run(): Promise<void> {
    const { row, ctx } = this
    const { signal } = this.stopper
    const meta = await ctx.torrents.info(row.url, signal).catch((e) => {
      throw signal.aborted ? new StoppedError('stopped') : e
    })
    const chosen = chosenFiles(meta, row.secret.files)
    if (!chosen.length) throw new FatalError('未选择要下载的文件。')
    const category = mainCategory(chosen)
    // 数据目录在保存位置里面，已经开始下的就不能再换地方
    if (row.secret.base && !(await exists(workDir(row)))) row.dir = folderFor(row.secret.base, category)
    Object.assign(row, { name: torrentTitle(meta, chosen), size: chosen.reduce((n, f) => n + f.size, 0), category })
    const work = workDir(row)
    await mkdir(work, { recursive: true })
    ctx.update(row)

    if (!row.secret.fetched) {
      await ensureSpace(row.dir, row.size! - row.received)
      const saved = row.secret.pieces
      row.secret.pieces = undefined
      ctx.persist(row)
      let kept = Date.now()
      await ctx.torrents.download(
        { hash: magnetHash(row.url)!, key: row.id, dir: work, files: row.secret.files ?? null, pieces: saved ? new Uint8Array(Buffer.from(saved, 'base64')) : null },
        {
          progress: (p) => {
            this.state = p
            if (p.phase === 'checking') return
            row.received = p.received
            if (Date.now() - kept < 5000) return
            kept = Date.now()
            ctx.persist(row)
          },
          pieces: (p) => {
            row.secret.pieces = p ? Buffer.from(p).toString('base64') : undefined
            ctx.persist(row)
          }
        },
        signal
      )
      row.secret.fetched = true
      row.received = row.size!
      ctx.persist(row)
    }
    this.moving = true
    await this.deliver(meta, chosen, work)
    await rm(work, { recursive: true, force: true })
  }

  /** 从数据目录移到最终位置。中途失败时，重试会接着移，不用重新下载 */
  private async deliver(meta: TorrentMeta, chosen: TorrentFile[], work: string): Promise<void> {
    const { row, ctx } = this
    const from = (f: TorrentFile): string => join(work, String(f.index))
    // 空文件不会出现在下载的数据里
    for (const f of chosen) if (!f.size) await writeFile(from(f), '')
    if (chosen.length === 1) {
      if (!(await exists(from(chosen[0])))) return this.lost()
      await reservePath(row, row.name, ctx.taken)
      return publish(row, from(chosen[0]), ctx)
    }
    const tree = join(work, 'files')
    const used = new Set<string>()
    for (const f of chosen) {
      const to = join(tree, uniqueIn(used, f.path.split('/').map((p) => safeName(p, '_')).join('/')))
      if (!(await exists(from(f)))) {
        if (await exists(to)) continue // 上次已经移过来了
        return this.lost()
      }
      await mkdir(dirname(to), { recursive: true })
      await rename(from(f), to)
    }
    await markDownloaded(tree, row.pageUrl ?? '')
    const { category } = row
    await reservePath(row, safeName(meta.name), ctx.taken, true)
    await rename(tree, row.path!)
    Object.assign(row, { name: row.path!.split(/[\\/]/).pop()!, category, received: row.size })
  }
  private lost(): never {
    this.row.secret.fetched = undefined
    this.row.received = 0
    throw new FatalError('未找到已下载的数据，可能已被移动或删除。请重新下载。')
  }
}

/** 清理后可能出现重名，系统又不区分大小写，后来的加上序号 */
function uniqueIn(used: Set<string>, path: string): string {
  const cut = path.lastIndexOf('/') + 1
  const [stem, ext] = splitExt(path.slice(cut))
  for (let i = 0; ; i++) {
    const p = path.slice(0, cut) + (i ? `${stem} (${i})${ext}` : path.slice(cut))
    const key = p.toLowerCase()
    if (used.has(key)) continue
    used.add(key)
    return p
  }
}

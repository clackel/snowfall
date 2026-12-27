import { execFile } from 'node:child_process'
import { access, readdir, statfs, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { splitExt } from '@shared/names'
import { FatalError } from './engine/errors'

export const PART = '.snowfall'
export const exists = (p: string): Promise<boolean> => access(p).then(() => true, () => false)

let queue: Promise<unknown> = Promise.resolve()
/**
 * 分配保存路径并立即登记到任务上。
 * 查重是异步的，两个同名任务同时查会拿到同一个路径，所以必须排队进行。
 */
export function reservePath(row: { dir: string; path: string | null }, name: string, taken: (p: string) => boolean, folder = false): Promise<void> {
  const mine = queue.then(async () => {
    const own = row.path
    row.path = await uniquePath(row.dir, name, (p) => p !== own && taken(p), folder)
  })
  queue = mine.catch(() => {})
  return mine
}

/** 不覆盖已有文件，也不和正在下载的任务抢名字。 */
async function uniquePath(dir: string, name: string, taken: (p: string) => boolean, folder: boolean): Promise<string> {
  const [stem, ext] = folder ? [name, ''] : splitExt(name)
  for (let i = 0; ; i++) {
    const p = join(dir, i ? `${stem} (${i})${ext}` : name)
    if (!taken(p) && !(await exists(p)) && !(await exists(p + PART))) return p
  }
}

export const formatBytes = (n: number): string => {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  while (n >= 1000 && i < units.length - 1) {
    n /= 1024
    i++
  }
  return `${i && n < 100 ? n.toFixed(1) : Math.round(n)} ${units[i]}`
}

export async function ensureSpace(dir: string, need: number): Promise<void> {
  if (need <= 0) return
  const s = await statfs(dir).catch(() => null)
  if (!s) return
  const free = s.bavail * s.bsize
  if (free < need) throw new FatalError(`磁盘空间不足（需要 ${formatBytes(need)}，可用 ${formatBytes(free)}），请清理磁盘或更改保存位置。`)
}

/** 和浏览器一样给文件（或整个文件夹）打上“来自网络”的标记，系统才会在打开程序前做安全检查。 */
export async function markDownloaded(path: string, url: string): Promise<void> {
  if (process.platform === 'darwin') {
    const stamp = Math.floor(Date.now() / 1000).toString(16)
    await new Promise<void>((r) =>
      execFile('/usr/bin/xattr', ['-r', '-w', 'com.apple.quarantine', `0081;${stamp};Snowfall;`, path], () => r())
    )
  } else if (process.platform === 'win32') {
    const origin = /^https?:/.test(url) ? new URL(url).origin : ''
    const inside = await readdir(path, { recursive: true, withFileTypes: true }).catch(() => null)
    const files = inside ? inside.filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name)) : [path]
    for (const f of files) await writeFile(`${f}:Zone.Identifier`, `[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=${origin}\r\n`).catch(() => {})
  }
}

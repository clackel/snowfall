import { chmodSync } from 'node:fs'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { magnetHash } from '@shared/magnet'
import type { Category, Settings, Task, TaskPage, TaskQuery } from '@shared/types'
import type { Cookie } from './engine/cookies'
import type { ResumeState } from './engine/segmented'

/** 只在主进程里用、不会发给界面的字段 */
export interface TaskSecret {
  headers?: Record<string, string>
  cookies?: Cookie[]
  mime?: string
  /** 已经探测过文件名和大小 */
  probed?: boolean
  /** 开了“按类型分文件夹”时的下载目录；知道文件类型后才能确定放进哪个子文件夹 */
  base?: string
  state?: ResumeState | null
  /** 视频：已选定的格式和每一路的断点 */
  formatId?: string
  parts?: Record<string, ResumeState>
  /** 种子：要下载的文件序号（空为全部）、已校验过的分块（base64）、数据是否已经下完只差移动 */
  files?: number[]
  pieces?: string
  fetched?: boolean
  /** 用户填写的校验值 */
  hash?: string
  /** 视频：字幕语言，以及是否嵌入视频 */
  subtitles?: string[]
  embed?: boolean
  /** 从网页中发现的媒体：所在网页的标题，用来命名 */
  title?: string
  /** 和文件一起保存的其他文件（字幕），删除时一并处理 */
  extras?: string[]
}
export type TaskRow = Task & { secret: TaskSecret }

const COLUMNS = [
  'id', 'kind', 'url', 'pageUrl', 'name', 'dir', 'path', 'size', 'received', 'status', 'error',
  'category', 'source', 'quality', 'createdAt', 'finishedAt', 'elapsedMs', 'proxied',
  'startAt', 'rank', 'verified', 'note'
] as const
/** 后来加的列，旧版本的数据库里没有 */
const ADDED = ['proxied INTEGER NOT NULL DEFAULT 0', 'startAt INTEGER', 'rank INTEGER NOT NULL DEFAULT 0', 'verified TEXT', 'note TEXT']

export class Store {
  private db: DatabaseSync

  constructor(file: string) {
    this.db = new DatabaseSync(file)
    // 未完成的任务会带登录 Cookie，数据库只允许当前用户读取
    if (file !== ':memory:') chmodSync(file, 0o600)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, url TEXT NOT NULL, pageUrl TEXT, name TEXT NOT NULL, dir TEXT NOT NULL,
        path TEXT, size INTEGER, received INTEGER NOT NULL, status TEXT NOT NULL, error TEXT, category TEXT NOT NULL,
        source TEXT NOT NULL, quality TEXT, createdAt INTEGER NOT NULL, finishedAt INTEGER, elapsedMs INTEGER NOT NULL,
        secret TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS tasks_created ON tasks(createdAt DESC);
      CREATE INDEX IF NOT EXISTS tasks_url ON tasks(url);
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `)
    const have = new Set(this.db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name))
    for (const column of ADDED) if (!have.has(column.split(' ')[0])) this.db.exec(`ALTER TABLE tasks ADD COLUMN ${column}`)
  }

  save(t: TaskRow): void {
    const cols = [...COLUMNS, 'secret']
    this.db
      .prepare(`INSERT OR REPLACE INTO tasks (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`)
      .run(...COLUMNS.map((c) => t[c] as SQLInputValue), JSON.stringify(t.secret))
  }
  saveAll(rows: TaskRow[]): void {
    this.db.exec('BEGIN')
    try {
      for (const r of rows) this.save(r)
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }
  remove(ids: string[]): void {
    const del = this.db.prepare('DELETE FROM tasks WHERE id = ?')
    for (const id of ids) del.run(id)
  }
  get(id: string): TaskRow | null {
    const r = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id)
    return r ? toRow(r) : null
  }
  /** 未完成的任务，按创建顺序 */
  unfinished(): TaskRow[] {
    return this.db.prepare(`SELECT * FROM tasks WHERE status != 'done' ORDER BY createdAt, rowid`).all().map(toRow)
  }
  finishedIds(): string[] {
    return this.db.prepare(`SELECT id FROM tasks WHERE status = 'done'`).all().map((r) => r.id as string)
  }
  findByUrl(url: string): Task | null {
    // 同一个种子的磁力链接可以带不同的服务器，只比较特征码
    const hash = magnetHash(url)
    const r = hash
      ? this.db.prepare('SELECT * FROM tasks WHERE url >= ? AND url < ? ORDER BY createdAt DESC LIMIT 1').get(`magnet:?xt=urn:btih:${hash}`, `magnet:?xt=urn:btih:${hash}~`)
      : this.db.prepare('SELECT * FROM tasks WHERE url = ? ORDER BY createdAt DESC LIMIT 1').get(url)
    return r ? publicTask(toRow(r)) : null
  }
  torrentUrls(): string[] {
    return this.db.prepare(`SELECT url FROM tasks WHERE kind = 'torrent'`).all().map((r) => r.url as string)
  }

  query(q: TaskQuery): TaskPage {
    const where: string[] = []
    const args: SQLInputValue[] = []
    for (const word of (q.text ?? '').trim().split(/\s+/).filter(Boolean)) {
      const like = `%${word.replace(/[\\%_]/g, '\\$&')}%`
      where.push(`(name LIKE ? ESCAPE '\\' OR url LIKE ? ESCAPE '\\' OR pageUrl LIKE ? ESCAPE '\\')`)
      args.push(like, like, like)
    }
    if (q.since) {
      where.push('createdAt >= ?')
      args.push(q.since)
    }
    // 侧栏数字跟随搜索和时间范围，但不受当前选中的状态/类型影响
    const base = where.length ? 'WHERE ' + where.join(' AND ') : ''
    const baseArgs = [...args]
    if (q.status === 'active') where.push(`status IN ('queued','running','paused')`)
    else if (q.status) {
      where.push('status = ?')
      args.push(q.status)
    }
    if (q.category) {
      where.push('category = ?')
      args.push(q.category)
    }
    const clause = where.length ? 'WHERE ' + where.join(' AND ') : ''
    const order = { time: 'createdAt DESC, rowid DESC', name: 'name COLLATE NOCASE', size: 'size DESC' }[q.sort ?? 'time']
    const items = this.db
      .prepare(`SELECT * FROM tasks ${clause} ORDER BY ${order} LIMIT ?`)
      .all(...args, Math.min(q.limit ?? 200, 5000))
      .map((r) => publicTask(toRow(r)))
    const sum = this.db
      .prepare(`SELECT COUNT(*) n, COALESCE(SUM(CASE WHEN status='done' THEN size END), 0) bytes FROM tasks ${clause}`)
      .get(...args)!
    const counts: TaskPage['counts'] = { all: 0, active: 0, done: 0, failed: 0, category: {} }
    for (const r of this.db.prepare(`SELECT status, category, COUNT(*) n FROM tasks ${base} GROUP BY status, category`).all(...baseArgs)) {
      const n = r.n as number
      counts.all += n
      counts[r.status === 'done' ? 'done' : r.status === 'failed' ? 'failed' : 'active'] += n
      const c = r.category as Category
      counts.category[c] = (counts.category[c] ?? 0) + n
    }
    return { items, total: sum.n as number, bytes: sum.bytes as number, counts }
  }

  loadSettings(defaults: Settings): Settings {
    const saved = Object.fromEntries(
      this.db.prepare('SELECT key, value FROM settings').all().map((r) => [r.key, JSON.parse(r.value as string)])
    )
    return { ...defaults, ...Object.fromEntries(Object.keys(defaults).filter((k) => k in saved).map((k) => [k, saved[k]])) }
  }
  saveSettings(patch: Partial<Settings>): void {
    const put = this.db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)')
    for (const [k, v] of Object.entries(patch)) put.run(k, JSON.stringify(v))
  }
  close(): void {
    this.db.close()
  }
}

const toRow = (r: Record<string, unknown>): TaskRow => ({ ...(r as unknown as Task), secret: JSON.parse(r.secret as string) })

export function publicTask(row: TaskRow): Task {
  const { secret: _secret, ...task } = row
  return task
}

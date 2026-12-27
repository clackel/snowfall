import { open } from 'node:fs/promises'
import type { Connector, OpenRequest } from './engine/connector'
import { parseContentRange, type ResumeState } from './engine/segmented'
import { PART } from './files'
import type { Probe } from './probe'
import type { TaskRow } from './store'

const SAMPLES = 4
const SAMPLE_SIZE = 32 * 1024

/** 从已下载的部分里均匀取几小段，头尾都取到，返回 [起点, 终点(不含)] */
export function samples(segments: ResumeState['segments'], count = SAMPLES, size = SAMPLE_SIZE): [number, number][] {
  const done = segments.filter(([start, , pos]) => pos > start)
  const total = done.reduce((n, [start, , pos]) => n + pos - start, 0)
  const picked = new Map<number, [number, number]>()
  for (let i = 0; i < count && total; i++) {
    let at = Math.floor(((total - 1) * i) / Math.max(1, count - 1))
    for (const [start, , pos] of done) {
      if (at < pos - start) {
        const from = Math.max(start, Math.min(start + at, pos - size))
        picked.set(from, [from, Math.min(pos, from + size)])
        break
      }
      at -= pos - start
    }
  }
  return [...picked.values()]
}

/**
 * 新链接给的是不是这个没下完的文件。
 * 下载地址过期后重新获取的链接往往完全不同，所以只看内容：大小一致，并且已下载的部分抽查几段都相同。
 */
export async function sameFile(connector: Connector, req: OpenRequest, row: TaskRow, p: Probe): Promise<boolean> {
  const state = row.secret.state
  if (!state || !row.path || state.total !== p.size) return false
  // 同一个网站上，两种版本标记都变了，说明文件已经更新。不同服务器之间的标记没有可比性
  const moved = new URL(row.url).host !== new URL(req.url).host
  if (!moved && state.etag && p.etag && state.etag !== p.etag && state.lastModified && p.lastModified && state.lastModified !== p.lastModified) return false
  const spots = samples(state.segments)
  if (!spots.length) return false
  const file = await open(row.path + PART, 'r')
  try {
    if ((await file.stat()).size !== state.total) return false
    for (const [from, to] of spots) {
      const mine = Buffer.alloc(to - from)
      const { bytesRead } = await file.read(mine, 0, mine.length, from)
      const theirs = await fetchRange(connector, req, from, to, state.total)
      if (bytesRead !== mine.length || !theirs?.equals(mine)) return false
    }
    return true
  } finally {
    await file.close()
  }
}

async function fetchRange(connector: Connector, req: OpenRequest, from: number, to: number, total: number): Promise<Buffer | null> {
  const { res } = await connector.open({ ...req, headers: { ...req.headers, Range: `bytes=${from}-${to - 1}` } })
  const range = parseContentRange(res.headers['content-range'])
  if (res.statusCode !== 206 || range?.start !== from || range.end !== to || range.total !== total) {
    res.destroy()
    return null
  }
  const chunks: Buffer[] = []
  for await (const c of res as AsyncIterable<Buffer>) chunks.push(c)
  return Buffer.concat(chunks)
}

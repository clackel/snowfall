import { readdir } from 'node:fs/promises'
import parseTorrent, { type ParsedTorrent } from 'parse-torrent'
import WebTorrent, { type Torrent } from 'webtorrent'
import { setupNetwork } from './net'
import type { InitOptions, Ops, Reply, Request, StartOptions, TorrentMeta, TorrentProgress } from './protocol'
import DiskStore from './store'
import { tune } from './tune'

/** 下载时要给别人上传，对方才愿意给得快；但不能把上行带宽占满 */
const UPLOAD_LIMIT = 1024 * 1024
/** 多久没收到数据算停滞 */
const STALLED_AFTER = 60_000
const BARS = 160
/** 同一个分块校验失败这么多次就放弃，免得反复下载坏数据耗费流量 */
const MAX_BAD = 8
const BOOTSTRAP = ['dht.transmissionbt.com:6881', 'router.bittorrent.com:6881', 'router.utorrent.com:6881', 'dht.libtorrent.org:25401']
/** 种子自己没带服务器时用来找人的公共服务器；私有种子绝不能用 */
const PUBLIC_TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce', 'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce', 'udp://exodus.desync.com:6969/announce'
]

interface Active {
  torrent: Torrent
  store: DiskStore
  /** 选中的文件涉及的分块 */
  need: number[]
  size: (piece: number) => number
  total: number
  /** 目录里已有上次的数据 */
  resumed: boolean
  given: Uint8Array | null
  heard: { bytes: number; at: number }
  finished: boolean
  /** 让 start 以失败结束 */
  abandon(e: Error): void
}

const utility = (process as unknown as { parentPort?: { postMessage(m: unknown): void; on(e: 'message', cb: (e: { data: Request }) => void): void } }).parentPort
const post = (m: Reply): void => void (utility ? utility.postMessage(m) : process.send!(m))
const active = new Map<string, Active>()
/** 收到了开始的命令、还没真正开始的任务 */
const starting = new Map<string, StartOptions>()
const fetching = new Map<string, { torrent: Torrent; reject: (e: Error) => void }>()
/** 取种子信息时认识的人，开始下载时直接找他们，不用重新等 */
const friends = new Map<string, string[]>()
let options: InitOptions
let limit = 0
let client: WebTorrent | null = null
let network: Promise<void> | null = null

/** 带着各任务的断点退出，主进程会重新启动本进程接着下 */
function leave(): void {
  post({ leaving: [...active].map(([key, a]) => [key, piecesOf(a)]) })
  setTimeout(() => process.exit(0), 200)
}
process.on('uncaughtException', leave)
process.on('unhandledRejection', leave)

async function connect(): Promise<WebTorrent> {
  await (network ??= setupNetwork(options, leave))
  if (client) return client
  client = new WebTorrent({
    // 只用 TCP。局域网广播和路由器端口映射都不用：前者会让同一网络的人看到在下载什么，后者要改动路由器
    utp: false, lsd: false, natUpnp: false, natPmp: false, tracker: { wrtc: false },
    dht: options.loopback ? false : { bootstrap: BOOTSTRAP }, maxConns: 80, uploadLimit: UPLOAD_LIMIT, downloadLimit: limit || -1
  })
  client.on('error', leave)
  for (const n of options.nodes) {
    const [host, port] = n.split(':')
    if (client.dht) client.dht.addNode({ host, port: Number(port) })
  }
  return client
}

const text = (v: unknown): string => {
  if (!(v instanceof Uint8Array)) return String(v ?? '')
  for (const enc of ['utf-8', 'gb18030']) {
    try {
      return new TextDecoder(enc, { fatal: true }).decode(v) // 国内早年的种子用 GBK
    } catch {
      /* 换下一种编码 */
    }
  }
  return new TextDecoder().decode(v)
}
const isPad = (f: Record<string, unknown>): boolean => text(f.attr).includes('p')

async function parse(data: Uint8Array): Promise<{ torrent: ParsedTorrent; meta: TorrentMeta }> {
  let torrent: ParsedTorrent
  try {
    torrent = await parseTorrent(data)
  } catch (e) {
    throw new Error(/info\.pieces/.test((e as Error).message) ? '暂不支持仅包含 v2 信息的种子。' : '种子文件无效或已损坏，请重新获取。')
  }
  const { info } = torrent
  const list = info.files ?? [info]
  const files = list.flatMap((f, index) => {
    if (isPad(f)) return []
    const parts = info.files ? ((f['path.utf-8'] ?? f.path) as unknown[]).map(text) : [text(info['name.utf-8'] ?? info.name)]
    return [{ index, size: f.length as number, path: parts.filter((p) => p && p !== '.' && p !== '..').join('/') || String(index) }]
  })
  const sane = torrent.length > 0 && list.every((f) => Number.isSafeInteger(f.length) && (f.length as number) >= 0) &&
    torrent.pieceLength > 0 && torrent.pieces.length === Math.ceil(torrent.length / torrent.pieceLength)
  if (!sane || !files.length) throw new Error('种子文件无效或已损坏，请重新获取。')
  return {
    torrent,
    meta: { hash: torrent.infoHash, name: text(info['name.utf-8'] ?? info.name), size: files.reduce((n, f) => n + f.size, 0), files, trackers: torrent.announce }
  }
}

const extra = (trackers: string[]): string[] => (trackers.length || options.loopback ? [] : PUBLIC_TRACKERS)

async function fetchTorrent(magnet: string): Promise<Uint8Array> {
  const parsed = await parseTorrent(magnet)
  const c = await connect()
  return new Promise((resolve, reject) => {
    const torrent = c.add(magnet, { deselect: true, announce: extra(parsed.announce), storeCacheSlots: 0 })
    const { infoHash } = parsed
    fetching.set(infoHash, { torrent, reject })
    const end = (): void => {
      fetching.delete(infoHash)
      torrent.destroy()
    }
    torrent.on('warning', () => {})
    torrent.on('error', (e: Error) => {
      end()
      reject(e)
    })
    torrent.on('metadata', () => {
      const data = torrent.torrentFile
      friends.set(infoHash, [...new Set([...torrent.wires.map((w) => `${w.remoteAddress}:${w.remotePort}`), ...torrent._peers.keys()])].filter((a) => /^[\d.]+:\d+$/.test(a)).slice(0, 200))
      end()
      resolve(data)
    })
  })
}

async function start(o: StartOptions): Promise<void> {
  starting.set(o.key, o)
  const { torrent: parsed } = await parse(o.data)
  const c = await connect()
  const list = parsed.info.files ?? [parsed.info]
  const store = new DiskStore(parsed.pieceLength, {
    path: o.dir, length: parsed.length, files: parsed.files.map((f, i) => ({ length: f.length, offset: f.offset, pad: isPad(list[i]) }))
  })
  const chosen = parsed.files.filter((f, i) => f.length > 0 && !isPad(list[i]) && (!o.files || o.files.includes(i)))
  const pieces = new Set<number>()
  for (const f of chosen) {
    for (let p = Math.floor(f.offset / parsed.pieceLength); p * parsed.pieceLength < f.offset + f.length; p++) pieces.add(p)
  }
  const last = parsed.pieces.length - 1
  const resumed = (await readdir(o.dir).catch(() => [])).length > 0
  // 全新的任务没有数据可校验，直接从零开始
  const given = resumed ? o.pieces : new Uint8Array(Math.ceil(parsed.pieces.length / 8))
  const lastSize = parsed.length - last * parsed.pieceLength
  if (starting.get(o.key) !== o) throw new Error('stopped') // 准备期间就被叫停了
  starting.delete(o.key)
  await new Promise<void>((resolve, reject) => {
    const torrent = c.add(parsed, {
      path: o.dir, preloadedStore: store, storeCacheSlots: 0, deselect: true, strategy: 'rarest', uploads: 6,
      announce: parsed.private ? [] : extra(parsed.announce), bitfield: given ?? undefined
    })
    const a: Active = {
      torrent, store, need: [...pieces].sort((x, y) => x - y), size: (p) => (p === last ? lastSize : parsed.pieceLength),
      total: chosen.reduce((n, f) => n + f.length, 0), resumed, given, heard: { bytes: -1, at: Date.now() }, finished: false, abandon: reject
    }
    active.set(o.key, a)
    tune(torrent, a.need)
    let left = new Set(pieces)
    const check = (): void => {
      if (left.size || a.finished) return
      a.finished = true
      // 选中的都齐了：立刻断开所有连接，不再上传
      setImmediate(() => {
        void close(o.key).then(() => resolve())
      })
    }
    const bad = new Map<string, number>()
    const fail = (e: Error): void => void close(o.key).then(() => reject(e))
    torrent.on('warning', (e: Error) => {
      const piece = /^Piece (\d+) failed verification/.exec(e.message)?.[1]
      if (!piece) return
      const times = (bad.get(piece) ?? 0) + 1
      bad.set(piece, times)
      if (times === MAX_BAD) fail(new Error('下载的数据多次未通过校验，种子可能已损坏。请稍后重试，或更换其他种子。'))
    })
    torrent.on('error', fail)
    torrent.on('verified', (i: number) => {
      left.delete(i)
      if (torrent.ready) check()
    })
    torrent.on('ready', () => {
      left = new Set(a.need.filter((p) => !torrent.bitfield!.get(p)))
      if (!left.size) return check()
      parsed.files.forEach((f, i) => {
        if (chosen.includes(f)) torrent.files[i].select()
      })
      for (const addr of friends.get(parsed.infoHash) ?? []) torrent.addPeer(addr)
    })
  })
}

const piecesOf = (a: Active): Uint8Array | null => (a.torrent.ready && a.torrent.bitfield ? Uint8Array.from(a.torrent.bitfield.buffer) : a.given)

async function close(key: string): Promise<Uint8Array | null> {
  const a = active.get(key)
  if (!a) return null
  active.delete(key)
  a.torrent.destroy()
  await a.store.finish() // 写到一半的分块也会写完，但不算进断点，下次重新下
  return piecesOf(a)
}

function progressOf(a: Active): TorrentProgress {
  const { torrent: t, need } = a
  const bars = Math.min(BARS, need.length)
  const fill = Array.from({ length: bars }, () => [0, 0])
  let got = 0
  let all = 0
  need.forEach((p, n) => {
    const size = a.size(p)
    const piece = t.pieces[p]
    const have = t.bitfield?.get(p) ? size : typeof piece === 'object' && piece ? Math.max(0, size - piece.missing) : 0
    got += have
    all += size
    const bar = fill[Math.floor((n * bars) / need.length)]
    bar[0] += have
    bar[1] += size
  })
  const segments: TorrentProgress['segments'] = []
  fill.forEach(([have, size], i) => {
    if (!have) return
    const from = i / bars
    const to = from + have / size / bars
    const prev = segments.at(-1)
    if (prev && Math.abs(prev[1] - from) < 1e-9) prev[1] = prev[2] = to
    else segments.push([from, to, to])
  })
  if (got !== a.heard.bytes) a.heard = { bytes: got, at: Date.now() }
  const speed = t.downloadSpeed
  return {
    phase: !t.ready ? (a.resumed ? 'checking' : 'connecting') : t.wires.length || got ? 'downloading' : 'connecting',
    // 分块会带上相邻文件的一点数据，按比例折算成所选文件的大小
    received: all ? Math.round((got / all) * a.total) : a.total, total: a.total,
    speed, upload: t.uploadSpeed, connections: t.wires.length, segments, stalled: t.ready && Date.now() - a.heard.at > STALLED_AFTER
  }
}
setInterval(() => {
  if (active.size) post({ progress: [...active].map(([key, a]) => [key, progressOf(a)]) })
}, 500)

const ops: { [K in keyof Ops]: (...a: Parameters<Ops[K]>) => ReturnType<Ops[K]> | Promise<ReturnType<Ops[K]>> } = {
  init: (o) => {
    options = o
    limit = o.limit
  },
  parse: async (data) => (await parse(data)).meta,
  fetch: fetchTorrent,
  cancel: (hash) => {
    const f = fetching.get(hash)
    fetching.delete(hash)
    f?.torrent.destroy()
    f?.reject(new Error('cancelled'))
  },
  start,
  stop: async (key) => {
    const early = starting.get(key)
    if (starting.delete(key)) return early!.pieces
    const a = active.get(key)
    const pieces = await close(key)
    a?.abandon(new Error('stopped'))
    return pieces
  },
  limit: (rate) => {
    limit = rate
    client?.throttleDownload(rate || -1)
  },
  leave: () => (client?.dht ? client.dht.toJSON().nodes.slice(0, 100).map((n) => `${n.host}:${n.port}`) : [])
}

const receive = async (r: Request): Promise<void> => {
  try {
    const value = await (ops[r.op] as (...a: unknown[]) => unknown)(...r.args)
    post({ id: r.id, value })
  } catch (e) {
    const { message, code } = e as NodeJS.ErrnoException
    post({ id: r.id, error: { message, code } })
  }
}
if (utility) utility.on('message', (e) => void receive(e.data))
else process.on('message', (m) => void receive(m as Request)).on('disconnect', () => process.exit(0))

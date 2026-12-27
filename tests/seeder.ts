import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import bencode from 'bencode'
import WebTorrent, { type Torrent } from 'webtorrent'

/** 扮演已经有完整文件的“其他用户” */
export interface SeedOptions {
  name: string
  files: { path: string; data: Uint8Array }[]
  tracker: string
  dir: string
  upload?: number
  pieceLength?: number
  /** 故意写错校验值，模拟损坏的种子 */
  broken?: boolean
}
type Seeding = Torrent & { uploaded: number; received: number; load(s: unknown, cb: () => void): void }
let torrent: Seeding
let client: WebTorrent & { throttleUpload(n: number): void; torrentPort: number }

process.on('message', (m: { seed?: SeedOptions; upload?: number; ask?: true }) => {
  if (m.seed) {
    const o = m.seed
    client = new WebTorrent({ dht: false, lsd: false, utp: false, natUpnp: false, natPmp: false, tracker: { wrtc: false }, uploadLimit: o.upload ?? -1 }) as typeof client
    const size = o.pieceLength ?? 64 * 1024
    const all = Buffer.concat(o.files.map((f) => f.data))
    const pieces = Array.from({ length: Math.ceil(all.length / size) }, (_, i) => createHash('sha1').update(all.subarray(i * size, (i + 1) * size)).digest())
    if (o.broken) pieces.at(-1)!.fill(1)
    const body = o.files.length === 1 ? { length: all.length } : { files: o.files.map((f) => ({ length: f.data.length, path: f.path.split('/') })) }
    const data = bencode.encode({ announce: o.tracker, info: { ...body, name: o.name, 'piece length': size, pieces: Buffer.concat(pieces) } })
    torrent = client.add(data as never, { path: o.dir, storeCacheSlots: 0, deselect: true, announce: [] }) as Seeding
    torrent.on('ready', () => torrent.load(Readable.from([all]), () => process.send!({ ready: { torrent: data, hash: torrent.infoHash, port: client.torrentPort } })))
  } else if (m.upload !== undefined) client.throttleUpload(m.upload)
  else if (m.ask) process.send!({ stats: { uploaded: torrent.uploaded, received: torrent.received, wires: torrent.wires.length } })
})
process.on('disconnect', () => process.exit(0))

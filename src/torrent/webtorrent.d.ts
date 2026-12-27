// WebTorrent 3 没有自带类型，这里只写用到的部分
declare module 'parse-torrent' {
  export interface ParsedTorrent {
    infoHash: string
    name: string
    length: number
    pieceLength: number
    pieces: string[]
    announce: string[]
    urlList: string[]
    private?: boolean
    files: { path: string; length: number; offset: number }[]
    info: Record<string, unknown> & { files?: Record<string, unknown>[] }
  }
  export default function parseTorrent(id: string | Uint8Array): Promise<ParsedTorrent>
}
declare module 'bencode' {
  const bencode: { encode(v: unknown): Uint8Array }
  export default bencode
}
declare module 'webtorrent' {
  import type { EventEmitter } from 'node:events'
  import type { ParsedTorrent } from 'parse-torrent'
  export interface Torrent extends EventEmitter {
    infoHash: string
    ready: boolean
    destroyed: boolean
    torrentFile: Uint8Array
    files: { select(): void }[]
    pieces: ({ length: number; missing: number } | null)[]
    bitfield?: { buffer: Uint8Array; get(i: number): boolean }
    wires: { remoteAddress?: string; remotePort?: number }[]
    downloadSpeed: number
    uploadSpeed: number
    _peers: Map<string, unknown>
    _update(): void
    _updateWireWrapper(): void
    _rarityMap: { _pieces: number[]; getRarestPiece(filter: (i: number) => boolean): number }
    addPeer(addr: string): boolean
    destroy(cb?: () => void): void
  }
  export default class WebTorrent extends EventEmitter {
    constructor(o: Record<string, unknown>)
    torrents: Torrent[]
    dht: { addNode(n: { host: string; port: number }): void; toJSON(): { nodes: { host: string; port: number }[] } }
    add(id: string | ParsedTorrent, o: Record<string, unknown>): Torrent
    throttleDownload(rate: number): void
    destroy(cb?: () => void): void
  }
}

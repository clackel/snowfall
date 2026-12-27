import type { Torrent } from 'webtorrent'

const REORDER = 1000
const UPDATE = 40

/**
 * WebTorrent 的“稀有优先”每挑一块就把所有分块扫一遍，下完的也会反复尝试，分块多或接近下完时会把进程卡住。
 * 这里改成每秒排一次还没下的分块，挑选时顺着往下找；并把每收到 16 KB 就触发一次的刷新合并起来。
 */
export function tune(torrent: Torrent, need: number[]): void {
  let timer: NodeJS.Timeout | null = null
  torrent._update = () => {
    timer ??= setTimeout(() => {
      timer = null
      torrent._updateWireWrapper()
    }, UPDATE)
  }
  torrent.once('close', () => timer && clearTimeout(timer))
  torrent.once('metadata', () => {
    const map = torrent._rarityMap
    // 数量一样时按固定的随机顺序，既分散又能让大家先合力下完同一块
    const luck = new Map(need.map((p) => [p, Math.random()]))
    let order = need
    let sortedAt = 0
    const cursors = new WeakMap<object, { order: number[]; at: number }>()
    map.getRarestPiece = (filter) => {
      // 同一轮挑选会带着同一个 filter 反复来问，记住上次找到哪了
      let c = cursors.get(filter)
      if (!c) {
        if (Date.now() - sortedAt > REORDER) {
          sortedAt = Date.now()
          order = need.filter((p) => !torrent.bitfield!.get(p)).sort((a, b) => map._pieces[a] - map._pieces[b] || luck.get(a)! - luck.get(b)!)
        }
        cursors.set(filter, (c = { order, at: 0 }))
      }
      while (c.at < c.order.length) {
        const p = c.order[c.at++]
        if (!torrent.bitfield!.get(p) && filter(p)) return p
      }
      return -1
    }
  })
}

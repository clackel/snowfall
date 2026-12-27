import { type ChildProcess, fork } from 'node:child_process'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type Child, Torrents } from '../src/main/torrents'
import type { SeedOptions } from './seeder'

/** setup.ts 打包好的程序放在这里 */
export const bundles = fileURLToPath(new URL('../node_modules/.torrent-test', import.meta.url))
/** 给用不到 BT 的测试 */
export const noTorrents = new Torrents({ dir: join(bundles, 'none'), direct: () => false, spawn: () => { throw new Error('unexpected') } })

/** 和正式运行时一样放在单独的进程里，只是换成普通的 Node 进程 */
export function spawnWorker(): Child & { process: ChildProcess } {
  const p = fork(join(bundles, 'worker.js'), { serialization: 'advanced', stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })
  return { process: p, post: (m) => void p.send(m as never), onMessage: (cb) => void p.on('message', cb as never), onExit: (cb) => void p.on('exit', cb), kill: () => void p.kill() }
}

export interface Announce {
  port: number
  event: string
  uploaded: number
  left: number
}
/** 最小的 tracker：谁来问，就把其他人的地址给他 */
export class Tracker {
  announces: Announce[] = []
  private peers = new Set<number>()
  private server = http.createServer((q, s) => {
    const u = new URL(q.url!, 'http://x')
    const n = (k: string): number => Number(u.searchParams.get(k) ?? 0)
    const port = n('port')
    const event = u.searchParams.get('event') ?? ''
    this.announces.push({ port, event, uploaded: n('uploaded'), left: n('left') })
    const others = [...this.peers].filter((p) => p !== port)
    if (event === 'stopped') this.peers.delete(port)
    else this.peers.add(port)
    const list = Buffer.concat(others.map((p) => Buffer.from([127, 0, 0, 1, p >> 8, p & 255])))
    s.end(Buffer.concat([Buffer.from(`d8:intervali1800e5:peers${list.length}:`), list, Buffer.from('e')]))
  })
  async start(): Promise<this> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r))
    return this
  }
  get url(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/announce`
  }
  stop(): void {
    this.server.closeAllConnections()
    this.server.close()
  }
}

export class Seeder {
  private p = fork(join(bundles, 'seeder.js'), { serialization: 'advanced' })
  torrent!: Uint8Array
  hash!: string
  port!: number
  private once<T>(key: string): Promise<T> {
    return new Promise((resolve) => {
      const on = (m: Record<string, T>): void => {
        if (!(key in m)) return
        this.p.off('message', on as never)
        resolve(m[key])
      }
      this.p.on('message', on as never)
    })
  }
  async start(o: SeedOptions): Promise<this> {
    const ready = this.once<{ torrent: Uint8Array; hash: string; port: number }>('ready')
    this.p.send({ seed: o })
    return Object.assign(this, await ready)
  }
  setUpload(n: number): void {
    this.p.send({ upload: n })
  }
  stats(): Promise<{ uploaded: number; received: number; wires: number }> {
    const s = this.once<{ uploaded: number; received: number; wires: number }>('stats')
    this.p.send({ ask: true })
    return s
  }
  stop(): void {
    this.p.kill()
  }
}

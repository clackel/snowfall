/** 主进程和 BT 进程之间的约定。BT 跑在单独的进程里：种子和对方发来的数据都不可信，出问题也不影响其他下载 */
export interface TorrentFile {
  index: number
  /** 种子里写的相对路径，用 / 分隔；只用来显示，存盘前还要再清理一遍 */
  path: string
  size: number
}
export interface TorrentMeta {
  hash: string
  name: string
  size: number
  files: TorrentFile[]
  trackers: string[]
}
export interface TorrentProgress {
  phase: 'connecting' | 'checking' | 'downloading'
  received: number
  total: number
  speed: number
  upload: number
  connections: number
  segments: [number, number, number][]
  /** 有一段时间没收到数据了 */
  stalled: boolean
}
export interface StartOptions {
  key: string
  /** 种子文件的内容 */
  data: Uint8Array
  /** 数据放在哪；每个文件以序号命名 */
  dir: string
  /** 要下载哪些文件，空为全部 */
  files: number[] | null
  /** 上次停下时已校验过的分块；没有就重新校验已有数据 */
  pieces: Uint8Array | null
}
export interface InitOptions {
  /** 绕开代理软件的虚拟网卡 */
  direct: boolean
  /** 允许连接本机，只在测试时用 */
  loopback: boolean
  /** 上次认识的 DHT 节点，形如 1.2.3.4:6881 */
  nodes: string[]
  limit: number
}
export interface Ops {
  init(o: InitOptions): void
  parse(data: Uint8Array): TorrentMeta
  /** 从其他用户那里取回磁力链接对应的种子文件，直到取到或被取消 */
  fetch(magnet: string): Uint8Array
  cancel(hash: string): void
  /** 选中的文件全部下完才返回 */
  start(o: StartOptions): void
  /** 停下并返回已校验过的分块 */
  stop(key: string): Uint8Array | null
  /** 字节/秒，0 为不限 */
  limit(rate: number): void
  /** 准备退出，返回认识的 DHT 节点 */
  leave(): string[]
}
export type Request = { [K in keyof Ops]: { id: number; op: K; args: Parameters<Ops[K]> } }[keyof Ops]
export type Reply =
  | { id: number; value: unknown }
  | { id: number; error: { message: string; code?: string } }
  | { progress: [key: string, state: TorrentProgress][] }
  /** 网络变了等原因需要重启进程，附上各任务的断点 */
  | { leaving: [key: string, pieces: Uint8Array | null][] }

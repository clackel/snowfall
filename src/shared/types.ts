export type TaskStatus = 'queued' | 'running' | 'paused' | 'done' | 'failed'
export type TaskKind = 'file' | 'video' | 'torrent'
export type Category = 'video' | 'audio' | 'image' | 'document' | 'archive' | 'program' | 'other'
export type Phase = 'connecting' | 'checking' | 'downloading' | 'merging' | 'converting' | 'subtitles'
/** 全部任务完成后要做的事 */
export type FinishAction = 'none' | 'sleep' | 'shutdown' | 'quit'

export interface Task {
  id: string
  kind: TaskKind
  url: string
  /** 来源网页 */
  pageUrl: string | null
  name: string
  dir: string
  path: string | null
  size: number | null
  received: number
  status: TaskStatus
  error: string | null
  category: Category
  source: 'manual' | 'browser'
  quality: string | null
  createdAt: number
  finishedAt: number | null
  /** 实际下载用时（不含暂停） */
  elapsedMs: number
  /** 1 表示有数据是经代理下载的 */
  proxied: 0 | 1
  /** 定时开始的时间；到了才开始排队 */
  startAt: number | null
  /** 排队时大的在前，相同则按添加顺序 */
  rank: number
  /** 与校验值核对的结果，没有核对过为 null */
  verified: 'ok' | 'bad' | null
  /** 已经完成，但有需要说明的情况，例如字幕未能下载 */
  note: string | null
}

/** 正在进行的任务的实时进度 */
export interface Live {
  id: string
  phase: Phase
  received: number
  total: number | null
  speed: number
  connections: number
  resumable: boolean
  /** 正在经代理下载 */
  proxied: boolean
  /** [起点, 终点, 已下载到]，按 0~1 归一化 */
  segments: [number, number, number][]
  /** 以下两项只有 BT 任务才有：上传速度；较长时间没有收到数据 */
  upload?: number
  stalled?: boolean
}

export interface TaskQuery {
  text?: string
  status?: 'active' | 'done' | 'failed'
  category?: Category
  /** 创建时间下限（毫秒） */
  since?: number
  sort?: 'time' | 'name' | 'size'
  limit?: number
}
export interface TaskPage {
  items: Task[]
  total: number
  /** 符合条件的已完成文件总大小 */
  bytes: number
  counts: { all: number; active: number; done: number; failed: number; category: Partial<Record<Category, number>> }
}

export interface VideoOption {
  id: string
  label: string
  note: string
  size: number | null
}
export interface Subtitle {
  /** 解析组件使用的语言代码 */
  id: string
  label: string
  /** 由网站自动生成或自动翻译 */
  auto: boolean
}
export interface TorrentFile {
  index: number
  path: string
  size: number
}
export type Inspection =
  | {
      type: 'torrent'
      /** 整理过的磁力链接 */
      url: string
      name: string
      size: number
      files: TorrentFile[]
      duplicate: Task | null
    }
  | {
      type: 'file'
      url: string
      name: string
      size: number | null
      mime: string
      resumable: boolean
      proxied: boolean
      duplicate: Task | null
      /** 之前没下完的同一个文件，可以换用这个链接接着下 */
      unfinished: Task | null
    }
  | {
      type: 'video'
      url: string
      title: string
      site: string
      uploader: string | null
      thumbnail: string | null
      duration: number | null
      options: VideoOption[]
      subtitles: Subtitle[]
      proxied: boolean
      duplicate: Task | null
    }
  | {
      type: 'playlist'
      url: string
      title: string
      site: string
      entries: { url: string; title: string; duration: number | null }[]
      options: VideoOption[]
    }

/** 小窗口要显示的内容 */
export interface PopupState {
  /** 新建下载时预先填好的链接 */
  text: string
  /** 浏览器送来的文件，信息已经查好 */
  found: Extract<Inspection, { type: 'file' | 'torrent' }> | null
  /** 正在显示的任务；为空说明还在新建 */
  id: string | null
  /** 打开窗口时就要显示的错误 */
  problem?: string
  /** 全部任务已完成，正在倒计时，at 是执行的时间 */
  finish?: { action: Exclude<FinishAction, 'none'>; at: number; failed: number }
}

export interface AddRequest {
  url: string
  kind?: TaskKind
  name?: string
  dir?: string
  size?: number | null
  mime?: string
  quality?: string
  /** 种子里要下载的文件序号，不填为全部 */
  files?: number[]
  /** 不新建任务，而是让这个没下完的任务换用新链接接着下 */
  resume?: string
  /** 定时开始 */
  startAt?: number
  /** 下载完成后核对的校验值 */
  hash?: string
  /** 视频字幕的语言代码 */
  subtitles?: string[]
  /** 字幕嵌入视频，而不是单独保存 */
  embed?: boolean
}

export interface Settings {
  dir: string
  /** 按类型放进子文件夹 */
  sortIntoFolders: boolean
  connections: number
  maxConcurrent: number
  /** 字节/秒，0 为不限 */
  speedLimit: number
  /** 全天限速，还是只在下面的时段内限速；起止时间是一天里的第几分钟 */
  limitWhen: 'always' | 'period'
  limitFrom: number
  limitTo: number
  /** 用哪个代理：系统设置的、不用、自己填的 */
  proxyMode: 'system' | 'none' | 'custom'
  proxyUrl: string
  /** 什么时候用：直连不通才用、总是用、只用于指定网站 */
  proxyWhen: 'fallback' | 'always' | 'listed'
  /** 走代理的网站，逗号或换行隔开 */
  proxySites: string
  /** 不走代理的网站 */
  directSites: string
  /** BT 绕开代理软件的虚拟网卡（TUN 模式），直接使用本机网络 */
  torrentDirect: boolean
  /** 视频编码：compat 优先 H.264，small 优先 AV1/HEVC */
  videoCodec: 'compat' | 'small'
  /** 解析视频时从哪个浏览器读取登录状态，空为不读取 */
  cookiesFrom: '' | 'chrome' | 'edge' | 'firefox' | 'safari' | 'brave'
  browserTakeover: boolean
  /** 接管浏览器下载时，先弹窗确认再开始 */
  confirmTakeover: boolean
  resumeOnLaunch: boolean
  openAtLogin: boolean
  notify: boolean
  /** 自动检查 Snowfall 的新版本 */
  checkUpdates: boolean
  /** 已经发过通知的新版本，每个版本只通知一次 */
  notifiedVersion: string
  theme: 'system' | 'light' | 'dark'
}

export interface AppInfo {
  version: string
  platform: string
  ytdlp: string
  bridgePort: number | null
  /** 扩展最近一次连接的时间 */
  extensionSeen: number | null
  /** 系统里设置的代理 */
  systemProxy: string | null
  /** 磁力链接默认由 Snowfall 打开；null 表示当前环境不支持设置 */
  opensMagnets: boolean | null
  /** 全部任务完成后要做的事，只对这一次有效 */
  finish: FinishAction
  /** 可以更新到的版本，没有则为 null */
  update: string | null
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: string }

export interface Api {
  query(q: TaskQuery): Promise<TaskPage>
  inspect(url: string, playlist?: boolean): Promise<Result<Inspection>>
  add(items: AddRequest[]): Promise<Result<string[]>>
  /** 读取本机的种子文件，返回对应的磁力链接 */
  readTorrent(data: Uint8Array): Promise<Result<string>>
  task(id: string): Promise<Task | null>
  /** 打开“新建下载”小窗口 */
  openAdd(text: string): Promise<void>
  /** 打开某个任务的小窗口 */
  openTask(id: string): Promise<void>
  /** 以下两个只给小窗口用：取要显示的内容、把窗口调到内容的高度 */
  popup(): Promise<PopupState | null>
  fit(height: number): Promise<void>
  pause(ids: string[] | 'all'): Promise<void>
  resume(ids: string[] | 'all'): Promise<void>
  /** 提到队伍最前面；定时的任务不再等到约定时间 */
  prioritize(ids: string[]): Promise<void>
  /** 核对已完成的文件 */
  verify(id: string, hash: string): Promise<Result<'ok' | 'bad'>>
  setFinish(action: FinishAction): Promise<Result<void>>
  /** 倒计时窗口里不再等待，立即执行 */
  finishNow(): Promise<void>
  restart(id: string): Promise<void>
  remove(ids: string[], withFiles: boolean): Promise<void>
  clearHistory(): Promise<void>
  openFile(id: string): Promise<Result<null>>
  reveal(id: string): Promise<Result<null>>
  copy(text: string): Promise<void>
  getSettings(): Promise<Settings>
  setSettings(patch: Partial<Settings>): Promise<Settings>
  pickDir(): Promise<string | null>
  info(): Promise<AppInfo>
  updateYtdlp(): Promise<Result<string>>
  /** 检查 Snowfall 的新版本，已是最新则返回 null */
  checkUpdate(): Promise<Result<string | null>>
  /** 在浏览器中打开新版本的下载页面 */
  openUpdate(): Promise<void>
  /** 设为或取消磁力链接的默认打开方式 */
  openMagnets(on: boolean): Promise<Result<void>>
  exportExtension(): Promise<Result<string>>
  onChanged(cb: () => void): () => void
  onLive(cb: (live: Live[]) => void): () => void
  /** 批量添加后回到任务列表 */
  onShowTasks(cb: () => void): () => void
  onInfo(cb: () => void): () => void
}

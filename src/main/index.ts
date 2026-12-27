import {
  app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, nativeTheme, Notification, powerSaveBlocker, session, shell, Tray, utilityProcess
} from 'electron'
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import tls from 'node:tls'
import { fileURLToPath } from 'node:url'
import { cleanMagnet } from '@shared/magnet'
import type { Api, AppInfo, Result, Settings } from '@shared/types'
import { startBridge } from './bridge'
import { Connector } from './engine/connector'
import { describeError } from './engine/errors'
import { ProxyRouter } from './engine/proxy'
import { exists, formatBytes } from './files'
import { Finisher } from './finish'
import { Manager } from './manager'
import { power, preparePower } from './power'
import { publicTask, Store } from './store'
import { Tools } from './tools'
import { type Child, Torrents } from './torrents'
import { Updates } from './updates'
import { mac, makeWindow, Popups } from './window'

const here = fileURLToPath(new URL('.', import.meta.url))
const resources = app.isPackaged ? process.resourcesPath : join(here, '../../resources')
const extensionSource = app.isPackaged ? join(resources, 'extension') : join(here, '../../extension')

if (process.env.SNOWFALL_USER_DATA) app.setPath('userData', process.env.SNOWFALL_USER_DATA)
app.setAppUserModelId('com.yukiss.snowfall')
if (!app.requestSingleInstanceLock()) app.exit()

let win: BrowserWindow | null = null
const popups = new Popups()
let tray: Tray | null = null
let quitting = false
/** 系统或命令行交来的链接和种子文件；启动完成前先攒着 */
let openLinks = (links: string[]): void => void waiting.push(...links)
const waiting: string[] = process.argv.slice(1).filter(isLink)
/** 由浏览器扩展启动：不显示主窗口，等扩展把要下载的内容发过来。任何网页都能打开这个链接，所以它只负责启动，不读取其中的内容 */
const isWake = (arg: string): boolean => /^snowfall[a-z-]*:/i.test(arg)
let quiet = process.argv.some(isWake)

app.on('open-url', (e, url) => {
  e.preventDefault()
  if (!isWake(url)) openLinks([url])
  else if (!app.isReady()) quiet = true
})
app.on('open-file', (e, path) => {
  e.preventDefault()
  openLinks([path])
})
void app.whenReady().then(main)

function isLink(arg: string): boolean {
  return /^https?:\/\/|^magnet:\?/i.test(arg) || (/\.torrent$/i.test(arg) && existsSync(arg))
}

async function main(): Promise<void> {
  try {
    // 公司内网等环境会装自己的根证书，和系统保持一致
    tls.setDefaultCACertificates([...new Set([...tls.getCACertificates('default'), ...tls.getCACertificates('system')])])
  } catch {
    /* 系统证书读不到就用内置的 */
  }
  const userData = app.getPath('userData')
  mkdirSync(userData, { recursive: true })
  const store = new Store(join(userData, 'snowfall.db'))
  let settings: Settings = store.loadSettings({
    dir: app.getPath('downloads'), sortIntoFolders: true, connections: 16, maxConcurrent: 3, speedLimit: 0, limitWhen: 'always', limitFrom: 8 * 60, limitTo: 23 * 60,
    proxyMode: 'system', proxyUrl: '', proxyWhen: 'fallback', proxySites: '', directSites: '', torrentDirect: true, videoCodec: 'compat', cookiesFrom: '', browserTakeover: true, confirmTakeover: true,
    resumeOnLaunch: true, openAtLogin: false, notify: true, checkUpdates: true, notifiedVersion: '', theme: 'system'
  })
  nativeTheme.themeSource = settings.theme

  const send = (channel: string, value?: unknown): void => {
    if (win && !win.isDestroyed()) win.webContents.send('on:' + channel, value)
    popups.send('on:' + channel, value)
  }
  const systemCache = new Map<string, { at: number; value: string | null }>()
  const systemProxy = async (url: string): Promise<string | null> => {
    const { origin } = new URL(url)
    const hit = systemCache.get(origin)
    if (hit && Date.now() - hit.at < 30_000) return hit.value
    const value = parsePac(await session.defaultSession.resolveProxy(url))
    systemCache.set(origin, { at: Date.now(), value })
    return value
  }
  const router = new ProxyRouter(() => settings, systemProxy)
  const tools = new Tools({
    bundled: join(resources, 'bin', app.isPackaged ? '' : `${process.platform}-${process.arch}`),
    userDir: userData,
    nodePath: process.execPath
  })
  const torrents = new Torrents({
    dir: join(userData, 'torrents'),
    direct: () => settings.torrentDirect,
    spawn: (): Child => {
      const p = utilityProcess.fork(join(here, 'torrent.js'), [], { serviceName: 'Snowfall BT', stdio: 'ignore' })
      return { post: (m) => p.postMessage(m), onMessage: (cb) => void p.on('message', cb), onExit: (cb) => void p.on('exit', cb), kill: () => void p.kill() }
    }
  })
  rmSync(join(userData, 'tmp'), { recursive: true, force: true }) // 上次异常退出可能留下的临时 Cookie 文件

  let blocker: number | null = null
  const refreshStatus = (): void => {
    const busy = manager.activeCount > 0
    // 等着定时开始时也不能睡眠，否则到点了不会开始
    const awake = busy || manager.waiting
    if (awake && blocker === null) blocker = powerSaveBlocker.start('prevent-app-suspension')
    else if (!awake && blocker !== null) {
      powerSaveBlocker.stop(blocker)
      blocker = null
    }
    if (mac) app.dock?.setBadge(busy ? String(manager.activeCount) : '')
    if (!busy) win?.setProgressBar(-1)
  }
  const finisher = new Finisher({
    show: (finish, closed) => {
      const popup = popups.open({ finish })
      popup.once('closed', closed)
      return () => {
        if (!popup.isDestroyed()) popup.destroy()
      }
    },
    run: (action) => {
      if (action === 'quit') return app.quit()
      power(action).then(
        () => { if (action === 'shutdown') app.quit() },
        () => new Notification({ title: action === 'sleep' ? '未能使电脑睡眠' : '未能关机', body: '系统拒绝了此操作，请手动执行。' }).show()
      )
    },
    changed: () => send('info')
  })
  let changeTimer: NodeJS.Timeout | null = null
  const manager = new Manager({
    store, tools, torrents, router,
    settings: () => settings,
    userAgent: session.defaultSession.getUserAgent().replace(/\s(?:Electron|Snowfall)\/\S+/gi, ''),
    trash: (p) => shell.trashItem(p),
    onChanged: () => {
      changeTimer ??= setTimeout(() => {
        changeTimer = null
        if (manager.busy) finisher.interrupt()
        refreshStatus()
        send('changed')
      }, 60)
    },
    onLive: (live) => {
      send('live', live)
      const total = live.reduce((n, l) => n + (l.total ?? 0), 0)
      const speed = live.reduce((n, l) => n + l.speed, 0)
      if (total) win?.setProgressBar(live.reduce((n, l) => n + (l.total ? l.received : 0), 0) / total)
      tray?.setToolTip(live.length ? `Snowfall · ${live.length} 个任务 · ${formatBytes(speed)}/s` : 'Snowfall')
    },
    onIdle: () => finisher.idle(),
    onFinished: (task) => {
      if (task.status === 'failed') finisher.failure()
      const popup = popups.showing(task.id)
      if (popup && !popup.isMinimized()) {
        // 小窗口还开着，就由它来告诉用户；只提到最前面，不打断正在做的事
        if (popup.isFocused()) return
        popup.showInactive()
        popup.moveTop()
        popup.flashFrame(true)
        return void popup.once('focus', () => popup.flashFrame(false))
      }
      if (!settings.notify || !Notification.isSupported() || win?.isFocused()) return
      const ok = task.status === 'done'
      const title = !ok ? '下载失败' : task.verified === 'bad' ? '文件校验未通过' : '下载完成'
      const n = new Notification({ title, body: [task.name, ok ? task.note : task.error].filter(Boolean).join('\n') })
      n.on('click', () => popups.open({ id: task.id }))
      n.show()
    }
  })

  const openUpdate = (): void => void shell.openExternal(updates.page)
  const updates = new Updates({
    current: app.getVersion(),
    router,
    found: (version) => {
      send('info')
      // 主窗口开着时，侧边栏里已经有提示
      if (settings.notifiedVersion === version || win?.isFocused() || !Notification.isSupported()) return
      settings = { ...settings, notifiedVersion: version }
      store.saveSettings({ notifiedVersion: version })
      const n = new Notification({ title: '发现新版本', body: `Snowfall ${version} 现已发布，点击前往下载页面。` })
      n.on('click', openUpdate)
      n.show()
    }
  })

  // 用户装的扩展是从这个文件夹加载的，应用升级后一并更新，浏览器下次启动时生效
  const extensionCopy = join(userData, 'extension', 'Snowfall-Extension')
  if (existsSync(extensionCopy)) {
    try {
      cpSync(extensionSource, extensionCopy, { recursive: true })
    } catch {
      /* 正被占用就等下次启动 */
    }
  }
  let extensionSeen: number | null = null
  const bridge = await startBridge({
    version: app.getVersion(),
    takeoverEnabled: () => settings.browserTakeover,
    seen: () => {
      const first = !extensionSeen || Date.now() - extensionSeen > 60_000
      extensionSeen = Date.now()
      if (first) send('info')
    },
    takeover: async (r) => {
      const { accepted, reason, found, id } = await manager.takeover(r, settings.confirmTakeover)
      if (accepted) popups.open({ found, id })
      return { accepted, reason }
    },
    page: async (r) => {
      manager.rememberPage(r)
      popups.open({ text: r.url })
    }
  })

  // ── 界面调用 ───────────────────────────────────────────────
  const attempt = async <T>(fn: () => Promise<T> | T): Promise<Result<T>> => {
    try {
      return { ok: true, value: await fn() }
    } catch (e) {
      return { ok: false, error: describeError(e) }
    }
  }
  const fileOf = async (id: string): Promise<string> => {
    const path = store.get(id)?.path
    if (!path || !(await exists(path))) throw new Error('未找到该文件，可能已被移动或删除。')
    return path
  }
  /** from 是发起调用的窗口 */
  const api = (from: BrowserWindow): Omit<Api, 'onChanged' | 'onLive' | 'onShowTasks' | 'onInfo'> => ({
    query: async (q) => store.query(q),
    inspect: (url, playlist) => attempt(() => manager.inspect(url, playlist)),
    add: (items) => attempt(() => {
      const ids = manager.add(items).map((t) => t.id)
      const popup = popups.get(from)
      if (popup && ids.length === 1) {
        // 接着下之前的任务时，它原来的窗口可能还开着
        const other = popups.showing(ids[0])
        if (other && other !== from) other.close()
        popup.id = ids[0]
      }
      else if (popup) {
        // 一次加了好几个，回到列表里看
        from.close()
        showWindow()
        send('tasks')
      }
      return ids
    }),
    readTorrent: (data) => attempt(() => manager.readTorrent(data)),
    task: async (id) => {
      const row = store.get(id)
      return row && publicTask(row)
    },
    openAdd: async (text) => void popups.open({ text }, from),
    openTask: async (id) => void popups.open({ id }, from),
    popup: async () => popups.get(from) ?? null,
    fit: async (height) => {
      if (popups.get(from)) popups.fit(from, height)
    },
    pause: (ids) => manager.pause(ids),
    resume: async (ids) => manager.resume(ids),
    prioritize: async (ids) => manager.prioritize(ids),
    verify: (id, hash) => attempt(() => manager.verify(id, hash)),
    setFinish: (action) => attempt(async () => {
      await preparePower(action)
      finisher.set(action)
    }),
    finishNow: async () => finisher.now(),
    restart: async (id) => manager.restart(id),
    remove: (ids, files) => manager.remove(ids, files),
    clearHistory: async () => manager.clearHistory(),
    openFile: (id) => attempt(async () => {
      const error = await shell.openPath(await fileOf(id))
      if (error) throw new Error(error)
      return null
    }),
    reveal: (id) => attempt(async () => {
      shell.showItemInFolder(await fileOf(id))
      return null
    }),
    copy: async (text) => clipboard.writeText(text),
    getSettings: async () => settings,
    setSettings: async (patch) => {
      const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, Math.round(v) || lo))
      if (patch.connections !== undefined) patch.connections = clamp(patch.connections, 1, 32)
      if (patch.maxConcurrent !== undefined) patch.maxConcurrent = clamp(patch.maxConcurrent, 1, 10)
      for (const k of ['limitFrom', 'limitTo'] as const) if (patch[k] !== undefined) patch[k] = clamp(patch[k], 0, 1439)
      if (patch.speedLimit !== undefined) patch.speedLimit = patch.speedLimit > 0 ? Math.max(64 * 1024, patch.speedLimit) : 0
      const torrentsRerouted = patch.torrentDirect !== undefined && patch.torrentDirect !== settings.torrentDirect
      const rerouted = (['proxyMode', 'proxyUrl', 'proxyWhen', 'proxySites', 'directSites'] as const).some((k) => k in patch && patch[k] !== settings[k])
      settings = { ...settings, ...patch }
      store.saveSettings(patch)
      nativeTheme.themeSource = settings.theme
      if ('openAtLogin' in patch && app.isPackaged) app.setLoginItemSettings({ openAtLogin: settings.openAtLogin })
      manager.settingsChanged()
      if (rerouted) {
        systemCache.clear()
        void manager.reconnect()
      }
      if (torrentsRerouted) void torrents.restart()
      return settings
    },
    pickDir: async () => {
      const r = await dialog.showOpenDialog(from, { properties: ['openDirectory', 'createDirectory'], defaultPath: settings.dir })
      return r.filePaths[0] ?? null
    },
    info: async (): Promise<AppInfo> => ({
      version: app.getVersion(), platform: process.platform, ytdlp: tools.version, bridgePort: bridge?.port ?? null, extensionSeen,
      systemProxy: await systemProxy('https://example.com/'),
      // 开发时运行的是 Electron 本身，设了也打不开 Snowfall
      opensMagnets: app.isPackaged ? app.isDefaultProtocolClient('magnet') : null,
      finish: finisher.action,
      update: updates.latest
    }),
    openMagnets: (on) => attempt(() => {
      if (!app.isPackaged) return
      if (on) app.setAsDefaultProtocolClient('magnet')
      else app.removeAsDefaultProtocolClient('magnet')
      if (app.isDefaultProtocolClient('magnet') === on) return
      // macOS 找不到其他能打开的应用时，会自动选用 Snowfall
      throw new Error(on ? '未能更改默认应用，请在系统设置中更改。' : '系统中没有其他可打开磁力链接的应用，将继续使用 Snowfall。')
    }),
    updateYtdlp: () => attempt(async () => {
      const connector = new Connector(router)
      try {
        return await tools.update(connector)
      } finally {
        connector.destroy()
      }
    }),
    checkUpdate: () => attempt(() => updates.check()),
    openUpdate: async () => openUpdate(),
    exportExtension: () => attempt(() => {
      // 放到固定位置，应用升级后浏览器里的扩展不会失效
      cpSync(extensionSource, extensionCopy, { recursive: true })
      shell.showItemInFolder(extensionCopy) // 要拖的是整个文件夹，所以打开上一级并选中它
      return extensionCopy
    })
  })

  // ── 窗口、托盘、菜单 ────────────────────────────────────────
  createWindow()
  for (const name of Object.keys(api(win!)) as (keyof ReturnType<typeof api>)[]) {
    ipcMain.handle('api:' + name, (event, ...args) => {
      const from = BrowserWindow.fromWebContents(event.sender)
      if (!from || (from !== win && !popups.get(from))) throw new Error('forbidden')
      return (api(from)[name] as (...a: unknown[]) => unknown)(...args)
    })
  }
  buildMenu()
  const icon = nativeImage.createFromPath(join(resources, mac ? 'trayTemplate.png' : 'tray.png'))
  tray = new Tray(icon)
  tray.setToolTip('Snowfall')
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开 Snowfall', click: showWindow },
    { label: '新建下载', click: () => popups.open({}) },
    { label: '全部暂停', click: () => void manager.pause('all') },
    { label: '全部继续', click: () => manager.resume('all') },
    { type: 'separator' },
    { label: '退出', click: () => app.quit() }
  ]))
  if (!mac) tray.on('click', showWindow)
  // Mac 写在应用信息里；Windows 要自己登记，卸载时由 installer.nsh 清除
  if (!mac && app.isPackaged) app.setAsDefaultProtocolClient('snowfall')

  openLinks = async (links) => {
    const urls: string[] = []
    let problem: string | undefined
    for (const link of links) {
      if (!/\.torrent$/i.test(link) || /^\w{2,}:/.test(link)) urls.push(cleanMagnet(link) ?? link)
      else {
        const r = await attempt(async () => manager.readTorrent(await readFile(link)))
        if (r.ok) urls.push(r.value)
        else problem = r.error
      }
    }
    if (urls.length || problem) popups.open({ text: urls.join('\n'), problem })
  }
  if (waiting.length) openLinks(waiting)
  app.on('second-instance', (_e, argv) => {
    const links = argv.slice(1).filter(isLink)
    if (links.length) openLinks(links)
    else if (!argv.some(isWake)) showWindow()
  })
  app.on('activate', showWindow)
  app.on('window-all-closed', () => {})
  app.on('before-quit', (e) => {
    if (quitting) return
    e.preventDefault()
    quitting = true
    updates.stop()
    // 等进度写盘后再退出，下次能从断点继续
    void Promise.race([manager.close(), new Promise((r) => setTimeout(r, 5000))]).finally(() => {
      bridge?.close()
      store.close()
      // 没有任务时上面会立刻完成，此时还在 before-quit 回调里，直接再退会被撤销，要等这一轮结束
      setImmediate(() => app.quit())
    })
  })

  manager.pump()
  updates.schedule(() => settings.checkUpdates)
  if (existsSync(tools.ffmpeg)) tools.warmUp()
}

function createWindow(): void {
  win = makeWindow('main', { width: 1120, height: 720, minWidth: 820, minHeight: 520 })
  win.once('ready-to-show', () => { if (!quiet) win?.show() })
  // 关窗口只是收起，下载继续；从托盘/程序坞可以再打开
  win.on('close', (e) => {
    if (quitting) return
    e.preventDefault()
    win?.hide()
  })
}

function showWindow(): void {
  if (!win) return
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

function buildMenu(): void {
  const add = async (): Promise<void> => {
    const url = (await clipboard.readText()).trim()
    popups.open({ text: /^https?:\/\/\S+$/.test(url) || cleanMagnet(url) ? url : '' }, win)
  }
  const line = { type: 'separator' as const }
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    // 系统自带的菜单项默认是英文，逐个写上中文名
    ...(mac ? [{ label: 'Snowfall', submenu: [
      { role: 'about' as const, label: '关于 Snowfall' }, line, { role: 'hide' as const, label: '隐藏 Snowfall' },
      { role: 'hideOthers' as const, label: '隐藏其他' }, { role: 'unhide' as const, label: '全部显示' }, line, { role: 'quit' as const, label: '退出 Snowfall' }
    ] }] : []),
    { label: '文件', submenu: [
      { label: '新建下载', accelerator: 'CmdOrCtrl+N', click: () => void add() }, line,
      mac ? { role: 'close', label: '关闭窗口' } : { role: 'quit', label: '退出' }
    ] },
    { label: '编辑', submenu: [
      { role: 'undo', label: '撤销' }, { role: 'redo', label: '重做' }, line, { role: 'cut', label: '剪切' },
      { role: 'copy', label: '复制' }, { role: 'paste', label: '粘贴' }, { role: 'selectAll', label: '全选' }
    ] },
    { label: '显示', submenu: [
      { role: 'resetZoom', label: '实际大小' }, { role: 'zoomIn', label: '放大' }, { role: 'zoomOut', label: '缩小' },
      { role: 'togglefullscreen', label: '切换全屏' }, ...(app.isPackaged ? [] : [{ role: 'toggleDevTools' as const }])
    ] },
    { role: 'window', label: '窗口', submenu: [
      { role: 'minimize', label: '最小化' }, ...(mac ? [{ role: 'zoom' as const, label: '缩放' }, line, { role: 'front' as const, label: '前置全部窗口' }] : [])
    ] }
  ]))
}

/** “PROXY 127.0.0.1:7897; DIRECT” → http://127.0.0.1:7897 */
function parsePac(pac: string): string | null {
  const m = /^\s*(PROXY|HTTPS|SOCKS5|SOCKS4|SOCKS)\s+([^\s;]+)/i.exec(pac)
  if (!m) return null
  const scheme = { PROXY: 'http', HTTPS: 'https', SOCKS5: 'socks5h', SOCKS4: 'socks4a', SOCKS: 'socks5h' }[m[1].toUpperCase()]
  return `${scheme}://${m[2]}`
}

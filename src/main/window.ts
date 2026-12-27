import { app, BrowserWindow, nativeTheme, screen, shell } from 'electron'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PopupState } from '@shared/types'

const here = fileURLToPath(new URL('.', import.meta.url))
export const mac = process.platform === 'darwin'

/** 主窗口和小窗口共用的外观、隔离设置 */
export function makeWindow(page: 'main' | 'popup', o: Electron.BrowserWindowConstructorOptions): BrowserWindow {
  const popup = page === 'popup'
  const colors = (): { back: string; ink: string } => {
    const dark = nativeTheme.shouldUseDarkColors
    return { back: dark ? (popup ? '#171d27' : '#10151d') : popup ? '#ffffff' : '#f2f6fb', ink: dark ? '#e6ecf4' : '#16202f' }
  }
  const overlay = (): Electron.TitleBarOverlayOptions => ({ color: colors().back, symbolColor: colors().ink, height: popup ? 40 : 52 })
  const win = new BrowserWindow({
    show: false, backgroundColor: colors().back,
    titleBarStyle: mac ? 'hiddenInset' : 'hidden',
    trafficLightPosition: popup ? { x: 14, y: 13 } : { x: 18, y: 19 },
    titleBarOverlay: mac ? false : overlay(),
    webPreferences: { preload: join(here, '../preload/index.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false },
    ...o
  })
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (e) => e.preventDefault())
  if (!mac) {
    const repaint = (): void => win.setTitleBarOverlay(overlay())
    nativeTheme.on('updated', repaint)
    win.once('closed', () => nativeTheme.off('updated', repaint))
  }
  if (process.env.ELECTRON_RENDERER_URL) void win.loadURL(`${process.env.ELECTRON_RENDERER_URL}#${page}`)
  else void win.loadFile(join(here, '../renderer/index.html'), { hash: page })
  return win
}

const WIDTH = 480

/** 新建下载 → 下载详情 → 下载完成，都在同一个小窗口里，和主窗口互不影响 */
export class Popups {
  private all = new Map<BrowserWindow, PopupState>()

  open(state: Partial<PopupState>, near?: BrowserWindow | null): BrowserWindow {
    const blank = (s: Partial<PopupState>): boolean => !s.id && !s.found && !s.finish
    const same = [...this.all].find(([, s]) => (state.id ? s.id === state.id : blank(s) && blank(state) && !state.text && !state.problem))
    if (same) {
      this.front(same[0])
      return same[0]
    }
    const win = makeWindow('popup', {
      width: WIDTH, height: 240, useContentSize: true, resizable: false, maximizable: false, fullscreenable: false, title: 'Snowfall',
      ...this.place(near)
    })
    this.all.set(win, { text: '', found: null, id: null, ...state })
    win.once('closed', () => this.all.delete(win))
    return win
  }

  get(win: BrowserWindow): PopupState | undefined {
    return this.all.get(win)
  }
  showing(id: string): BrowserWindow | null {
    return [...this.all].find(([, s]) => s.id === id)?.[0] ?? null
  }
  send(channel: string, value: unknown): void {
    for (const win of this.all.keys()) win.webContents.send(channel, value)
  }

  /** 高度跟着内容走；第一次量好高度才显示，避免闪一下空白 */
  fit(win: BrowserWindow, height: number): void {
    const { workArea } = screen.getDisplayMatching(win.getBounds())
    const h = Math.min(workArea.height - 24, Math.max(120, Math.ceil(height) || 0))
    win.setContentSize(WIDTH, h)
    const [x, y] = win.getPosition()
    const bottom = workArea.y + workArea.height - 12
    if (y + h > bottom) win.setPosition(x, Math.max(workArea.y, bottom - h))
    if (!win.isVisible() && !win.isMinimized()) this.front(win)
  }

  front(win: BrowserWindow): void {
    if (win.isMinimized()) win.restore()
    if (mac) {
      win.show()
      app.focus({ steal: true })
    } else {
      // Windows 不让后台程序抢焦点，先置顶再取消，至少能保证窗口在最前面
      win.setAlwaysOnTop(true)
      win.show()
      win.focus()
      win.setAlwaysOnTop(false)
    }
  }

  private place(near?: BrowserWindow | null): { x: number; y: number } {
    const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
    const base = near?.isVisible() && !near.isMinimized() ? near.getBounds() : workArea
    let x = Math.round(base.x + (base.width - WIDTH) / 2)
    let y = Math.round(base.y + base.height * 0.24)
    // 同时弹出好几个时错开，不要完全叠在一起
    while ([...this.all.keys()].some((w) => Math.abs(w.getPosition()[0] - x) < 12 && Math.abs(w.getPosition()[1] - y) < 12)) {
      x += 26
      y += 26
    }
    return { x, y }
  }
}

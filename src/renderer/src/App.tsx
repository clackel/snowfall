import { AppWindow, ArrowDownToLine, CircleArrowUp, CircleCheck, CircleX, Layers, Plus, Search, Settings as Gear, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CATEGORY_LABEL, extractUrls } from '@shared/names'
import { limitNow } from '@shared/time'
import type { AppInfo, Category, FinishAction, Live, Settings, TaskPage, TaskQuery } from '@shared/types'
import { BrowserPage } from './BrowserPage'
import { Select } from './controls'
import { bytes, speed } from './format'
import { CATEGORY_ICON, type Icon } from './icons'
import { NavItem, Pill, useLinger } from './motion'
import { SettingsPage } from './SettingsPage'
import { AFTER, TaskList } from './TaskList'
import { readTorrents } from './torrents'

type View = { page: 'tasks'; status?: TaskQuery['status']; category?: Category } | { page: 'browser' } | { page: 'settings' }

const PAGE = 200
type Sort = NonNullable<TaskQuery['sort']>
const RANGES: [number, string][] = [[0, '全部时间'], [1, '今天'], [7, '最近 7 天'], [30, '最近 30 天'], [365, '最近一年']]
const SORTS: [Sort, string][] = [['time', '按时间'], ['name', '按名称'], ['size', '按大小']]

export function App() {
  const [view, setView] = useState<View>({ page: 'tasks' })
  const [text, setText] = useState('')
  const [days, setDays] = useState(0)
  const [sort, setSort] = useState<Sort>('time')
  const [limit, setLimit] = useState(PAGE)
  /** scope 和 text 是查到这批结果时的条件，列表据此决定怎样播放动效 */
  const [page, setPage] = useState<(TaskPage & { scope: string; text: string }) | null>(null)
  const [live, setLive] = useState<Map<string, Live>>(new Map())
  const [now, setNow] = useState({ count: 0, speed: 0 })
  const [settings, setSettings] = useState<Settings | null>(null)
  const [info, setInfo] = useState<AppInfo | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  const [, tick] = useState(0) // 限速时段变化时，刷新侧栏显示的限速
  const said = useLinger(toast, 200)
  const search = useRef<HTMLInputElement>(null)

  const query = useMemo<TaskQuery>(() => {
    const today = new Date()
    today.setHours(0, 0, 0, 0)
    return {
      text, sort, limit,
      since: days ? today.getTime() - (days - 1) * 86400_000 : undefined,
      ...(view.page === 'tasks' ? { status: view.status, category: view.category } : {})
    }
  }, [text, sort, limit, days, view])

  const latest = useRef(0)
  const refresh = useCallback(async () => {
    const n = ++latest.current
    const result = await window.api.query(query)
    if (n !== latest.current) return // 丢弃过时的查询结果
    setPage({ ...result, scope: [query.status, query.category, query.since, query.sort].join(), text: query.text ?? '' })
    const running = new Set(result.items.filter((t) => t.status === 'running').map((t) => t.id))
    setLive((old) => new Map([...old].filter(([id]) => running.has(id))))
  }, [query])

  useEffect(() => {
    void refresh()
    return window.api.onChanged(() => void refresh())
  }, [refresh])
  useEffect(() => {
    const loadInfo = (): void => void window.api.info().then(setInfo)
    void window.api.getSettings().then(setSettings)
    loadInfo()
    const minute = setInterval(() => tick((n) => n + 1), 30_000)
    const offs = [
      () => clearInterval(minute),
      window.api.onLive((l) => {
        setNow({ count: l.length, speed: l.reduce((n, x) => n + x.speed, 0) })
        // 刚结束的任务先保留最后的进度，等列表刷新时再清掉，避免闪一下“正在连接”
        setLive((old) => new Map([...old, ...l.map((x): [string, Live] => [x.id, x])]))
      }),
      window.api.onShowTasks(() => setView({ page: 'tasks' })),
      window.api.onInfo(loadInfo)
    ]
    return () => offs.forEach((off) => off())
  }, [])
  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(null), 4000)
    return () => clearTimeout(t)
  }, [toast])

  // 在窗口任意位置粘贴或拖入链接即可新建下载
  useEffect(() => {
    const typing = (t: EventTarget | null): boolean => t instanceof HTMLElement && !!t.closest('input, textarea, dialog')
    const paste = (e: ClipboardEvent): void => {
      const urls = extractUrls(e.clipboardData?.getData('text') ?? '')
      if (!typing(e.target) && urls.length) void window.api.openAdd(urls.join('\n'))
    }
    const over = (e: DragEvent): void => e.preventDefault()
    const drop = (e: DragEvent): void => {
      e.preventDefault()
      const files = [...(e.dataTransfer?.files ?? [])]
      if (files.length) {
        return void readTorrents(files).then((r) => {
          if (r.urls.length) void window.api.openAdd(r.urls.join('\n'))
          if (r.problem) setToast(r.problem)
        })
      }
      const urls = extractUrls(e.dataTransfer?.getData('text/uri-list') || e.dataTransfer?.getData('text') || '')
      if (urls.length) void window.api.openAdd(urls.join('\n'))
    }
    const key = (e: KeyboardEvent): void => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'f') {
        e.preventDefault()
        search.current?.focus()
      }
    }
    window.addEventListener('paste', paste)
    window.addEventListener('dragover', over)
    window.addEventListener('drop', drop)
    window.addEventListener('keydown', key)
    return () => {
      window.removeEventListener('paste', paste)
      window.removeEventListener('dragover', over)
      window.removeEventListener('drop', drop)
      window.removeEventListener('keydown', key)
    }
  }, [])

  const patch = async (p: Partial<Settings>): Promise<void> => setSettings(await window.api.setSettings(p))
  const open = (v: View): void => {
    setView(v)
    setLimit(PAGE)
  }
  const finish = async (action: FinishAction): Promise<void> => {
    const r = await window.api.setFinish(action)
    if (!r.ok) setToast(r.error)
  }
  const counts = page?.counts
  const limited = settings ? limitNow(settings) : 0

  const nav = (label: string, icon: Icon, target: View, count?: number, tone?: string, lively?: boolean) => {
    const current =
      view.page === target.page &&
      (view.page !== 'tasks' || target.page !== 'tasks' || (view.status === target.status && view.category === target.category))
    return <NavItem key={label} label={label} icon={icon} current={current} count={count} tone={tone} lively={lively} onOpen={() => open(target)} />
  }
  if (!settings) return null

  return (
    <div className="app">
      <aside>
        <Pill at={JSON.stringify(view)} />
        <div className="brand drag">Snowfall</div>
        <nav aria-label="下载">
          {nav('全部', Layers, { page: 'tasks' }, counts?.all)}
          {nav('进行中', ArrowDownToLine, { page: 'tasks', status: 'active' }, counts?.active, 'accent', true)}
          {nav('已完成', CircleCheck, { page: 'tasks', status: 'done' }, counts?.done, undefined, true)}
          {nav('失败', CircleX, { page: 'tasks', status: 'failed' }, counts?.failed, 'bad')}
        </nav>
        <nav aria-label="类型">
          <h2>类型</h2>
          {(Object.keys(CATEGORY_LABEL) as Category[]).map((c) =>
            nav(CATEGORY_LABEL[c], CATEGORY_ICON[c], { page: 'tasks', category: c }, counts?.category[c])
          )}
        </nav>
        <nav aria-label="应用" className="bottom">
          {info?.update && (
            <button className="nav update" onClick={() => void window.api.openUpdate()}>
              <CircleArrowUp size={16} strokeWidth={1.8} /><span>下载新版本</span><em>{info.update}</em>
            </button>
          )}
          {nav('浏览器接管', AppWindow, { page: 'browser' })}
          {nav('设置', Gear, { page: 'settings' })}
        </nav>
        <div className="meter" data-busy={now.count > 0 || undefined}>
          <strong>{now.count ? speed(now.speed) : '空闲'}</strong>
          <span>{limited ? `限速 ${speed(limited)}` : '不限速'}</span>
          {info && info.finish !== 'none' && <span className="after">{AFTER[info.finish]}</span>}
        </div>
      </aside>

      <main>
        {view.page === 'tasks' && (
          <>
            <header className="drag">
              <div className="search">
                <Search size={15} strokeWidth={2} />
                <input ref={search} type="search" aria-label="搜索" placeholder="搜索文件名或链接" value={text} onChange={(e) => setText(e.target.value)} />
                {text && <button className="icon" aria-label="清除搜索内容" onClick={() => { setText(''); search.current?.focus() }}><X size={14} strokeWidth={2.2} /></button>}
              </div>
              <Select label="时间范围" value={days} options={RANGES} onChange={setDays} />
              <Select label="排序方式" value={sort} options={SORTS} onChange={setSort} />
              <button className="primary" onClick={() => void window.api.openAdd('')}>
                <Plus size={16} strokeWidth={2.2} />新建下载
              </button>
            </header>
            {page && (
              <TaskList
                scope={page.scope}
                text={page.text}
                tasks={page.items}
                live={live}
                summary={`${page.total} 项${page.bytes ? `，已下载 ${bytes(page.bytes)}` : ''}`}
                more={page.total > page.items.length ? () => setLimit(limit + PAGE) : undefined}
                filtered={!!(text || days || view.status || view.category)}
                finish={info?.finish ?? 'none'}
                onFinish={(a) => void finish(a)}
                onAdd={() => void window.api.openAdd('')}
                onToast={setToast}
              />
            )}
          </>
        )}
        {view.page === 'browser' && <BrowserPage info={info} settings={settings} patch={patch} onToast={setToast} />}
        {view.page === 'settings' && <SettingsPage info={info} settings={settings} patch={patch} reload={() => void window.api.info().then(setInfo)} />}
      </main>

      <div className="toast" role="status">{said && <p data-leaving={!toast || undefined}>{said}</p>}</div>
    </div>
  )
}

import { ArrowDownToLine, ArrowUpToLine, Copy, FolderOpen, Pause, Play, RotateCw, Trash2 } from 'lucide-react'
import { type KeyboardEvent, type MouseEvent, type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import type { FinishAction, Live, Task } from '@shared/types'
import { Select } from './controls'
import { bytes, host, remaining, speed, when } from './format'
import { Glyph, Rows, useMoment } from './motion'

export const AFTER: Record<FinishAction, string> = { none: '完成后不执行操作', sleep: '全部完成后睡眠', shutdown: '全部完成后关机', quit: '全部完成后退出' }
const ACTIONS = (Object.keys(AFTER) as FinishAction[]).map((k): [FinishAction, string] => [k, AFTER[k]])

interface Props {
  tasks: Task[]
  live: Map<string, Live>
  /** 分类、时间范围和排序方式。变了就换一整份列表 */
  scope: string
  text: string
  summary: string
  more?: () => void
  filtered: boolean
  /** 全部任务完成后要做的事 */
  finish: FinishAction
  onFinish: (a: FinishAction) => void
  onAdd: () => void
  onToast: (s: string) => void
}

export function TaskList({ tasks, live, scope, text, summary, more, filtered, finish, onFinish, onAdd, onToast }: Props) {
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [removing, setRemoving] = useState<Task[] | null>(null)
  const anchor = useRef<string | null>(null)
  const ids = tasks.map((t) => t.id)
  const selected = tasks.filter((t) => picked.has(t.id))

  const pick = (e: MouseEvent, id: string): void => {
    if (e.shiftKey && anchor.current && ids.includes(anchor.current)) {
      const [a, b] = [ids.indexOf(anchor.current), ids.indexOf(id)].sort((x, y) => x - y)
      return setPicked(new Set(ids.slice(a, b + 1)))
    }
    anchor.current = id
    if (e.metaKey || e.ctrlKey) {
      const next = new Set(picked)
      if (!next.delete(id)) next.add(id)
      setPicked(next)
    } else setPicked(new Set([id]))
  }
  const open = async (t: Task): Promise<void> => {
    if (t.status !== 'done') return window.api.openTask(t.id)
    const r = await window.api.openFile(t.id)
    if (!r.ok) onToast(r.error)
  }
  const reveal = async (t: Task): Promise<void> => {
    const r = await window.api.reveal(t.id)
    if (!r.ok) onToast(r.error)
  }
  const running = (t: Task): boolean => t.status === 'running' || t.status === 'queued'
  const toggle = (list: Task[]): void => {
    const on = list.filter(running).map((t) => t.id)
    if (on.length) void window.api.pause(on)
    else void window.api.resume(list.filter((t) => t.status !== 'done').map((t) => t.id))
  }
  const key = (e: KeyboardEvent): void => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'a') {
      e.preventDefault()
      setPicked(new Set(ids))
    } else if (e.key === 'Escape') setPicked(new Set())
    else if (!selected.length) return
    else if (e.key === 'Delete' || e.key === 'Backspace') setRemoving(selected)
    else if (e.key === 'Enter' && e.target === e.currentTarget) void open(selected[0])
    else if (e.key === ' ' && e.target === e.currentTarget) {
      e.preventDefault()
      toggle(selected)
    }
  }

  if (!tasks.length) {
    return filtered ? (
      <div className="empty"><p>未找到符合条件的记录</p></div>
    ) : (
      <div className="empty">
        <ArrowDownToLine size={32} strokeWidth={1.4} />
        <p>复制下载链接、视频页面地址或磁力链接后，按 {window.platform === 'darwin' ? '⌘V' : 'Ctrl+V'} 粘贴即可新建下载</p>
        <button onClick={onAdd}>新建下载</button>
      </div>
    )
  }
  return (
    <>
      <div className="bar">
        {selected.length > 1 ? (
          <>
            <span>已选 {selected.length} 项</span>
            {selected.some((t) => t.status !== 'done') && (
              <button className="quiet" onClick={() => toggle(selected)}>{selected.some(running) ? '暂停' : '继续'}</button>
            )}
            <button className="quiet" onClick={() => setRemoving(selected)}>删除</button>
            <button className="quiet" onClick={() => setPicked(new Set())}>取消选择</button>
          </>
        ) : (
          <>
            <span>{summary}</span>
            {tasks.some(running) && <button className="quiet" onClick={() => void window.api.pause('all')}>全部暂停</button>}
            {tasks.some((t) => t.status === 'paused') && <button className="quiet" onClick={() => void window.api.resume('all')}>全部继续</button>}
            {(finish !== 'none' || tasks.some(running)) && <Select label="全部任务完成后" value={finish} options={ACTIONS} onChange={onFinish} />}
          </>
        )}
      </div>
      <Rows key={scope} order={ids.join()} text={text} className="tasks" tabIndex={0} onKeyDown={key} aria-label="下载任务">
        {tasks.map((t) => (
          <Row
            key={t.id} task={t} live={live.get(t.id)} selected={picked.has(t.id)}
            onPick={(e) => pick(e, t.id)} onOpen={() => void open(t)} onReveal={() => void reveal(t)}
            onToggle={() => toggle([t])} onFirst={() => void window.api.prioritize([t.id])} onRemove={() => setRemoving([t])}
            onCopy={() => void window.api.copy(t.url).then(() => onToast('下载链接已复制'))}
          />
        ))}
        {more && <li className="more"><button onClick={more}>显示更多</button></li>}
      </Rows>
      {removing && (
        <RemoveDialog
          tasks={removing}
          onClose={() => setRemoving((now) => (now === removing ? null : now))}
          onConfirm={(files) => {
            void window.api.remove(removing.map((t) => t.id), files)
            setPicked(new Set())
          }}
        />
      )}
    </>
  )
}

interface RowProps {
  task: Task
  live?: Live
  selected: boolean
  onPick: (e: MouseEvent) => void
  onOpen: () => void
  onReveal: () => void
  onToggle: () => void
  onFirst: () => void
  onRemove: () => void
  onCopy: () => void
}

function Row({ task: t, live, selected, onPick, onOpen, onReveal, onToggle, onFirst, onRemove, onCopy }: RowProps) {
  const moment = useMoment(t.status)
  const fresh = useRef(true)
  useEffect(() => { fresh.current = false }, [])
  const finishing = moment === 'done'
  const active = t.status !== 'done'
  const received = live?.received ?? t.received
  const total = live?.total ?? t.size
  const ratio = total ? Math.min(1, received / total) : 0

  let state: ReactNode
  if (t.status === 'done') {
    const secs = t.elapsedMs / 1000
    state = (
      <>
        <span>{bytes(t.size)}</span>
        <span>{when(t.finishedAt ?? t.createdAt)}</span>
        {t.verified && <span className={t.verified === 'ok' ? 'good' : 'bad'}>{VERIFIED[t.verified]}</span>}
        {t.note && <span className="via">{t.note}</span>}
        {secs > 0.5 && t.size ? <span>平均 {speed(t.size / secs)}</span> : null}
        {t.proxied ? <span className="via" data-tip="该文件的全部或部分数据通过代理下载">通过代理</span> : null}
        <span className="src">{host(t.pageUrl ?? t.url)}</span>
      </>
    )
  } else if (t.status === 'failed') state = <span className="bad" data-tip={t.error ?? undefined}>{t.error}</span>
  else if (t.status === 'paused') state = <><span>已暂停</span><span>{progress(received, total)}</span></>
  else if (t.status === 'queued') state = <><span>{t.startAt ? `将于${when(t.startAt)} 开始` : t.rank ? '等待下载，已优先' : '等待下载'}</span>{received > 0 && <span>{progress(received, total)}</span>}</>
  else if (!live || live.phase !== 'downloading' || live.stalled) state = <><span>{waiting(t, live)}</span>{live?.stalled && received > 0 && <span>{progress(received, total)}</span>}</>
  else {
    state = (
      <>
        <span className="now">{speed(live.speed)}</span>
        <span>{progress(received, total)}</span>
        {total && live.speed ? <span>{remaining((total - received) / live.speed)}</span> : null}
        {t.kind === 'torrent' ? <><span>{live.connections} 个连接</span><span>上传 {speed(live.upload ?? 0)}</span></> : <span>{live.connections} 线程</span>}
        {live.proxied && <span className="via" data-tip="正在使用代理流量，可在“设置 > 网络”中更改">通过代理</span>}
        {!live.resumable && <span data-tip="暂停后需重新下载">不支持断点续传</span>}
      </>
    )
  }
  const button = (label: string, icon: ReactNode, fn: () => void) => (
    <button className="icon" data-tip={label} aria-label={label} onClick={(e) => { e.stopPropagation(); fn() }} onDoubleClick={(e) => e.stopPropagation()}>{icon}</button>
  )
  return (
    <li className="task" data-id={t.id} data-status={t.status} data-moment={moment ?? undefined} aria-selected={selected} onClick={onPick} onDoubleClick={onOpen}>
      <Glyph category={t.category} falling={t.status === 'running' && moving(live)} moment={moment} />
      <div className="body">
        <div className="name" data-tip={t.name}>{t.name}</div>
        {((active && (t.status === 'running' || received > 0)) || finishing) && (
          <Threads live={live} ratio={ratio} busy={t.status === 'running'} merging={processing(live)} full={finishing} grow={!fresh.current} />
        )}
        <div className="meta">{state}</div>
      </div>
      <div className="actions">
        {t.status === 'done' && button('在文件夹中显示', <FolderOpen size={16} />, onReveal)}
        {t.status === 'done' && button('重新下载', <RotateCw size={16} />, () => void window.api.restart(t.id))}
        {t.status === 'queued' && button(t.startAt ? '立即开始' : '优先下载', t.startAt ? <Play size={16} /> : <ArrowUpToLine size={16} />, onFirst)}
        {(t.status === 'running' || t.status === 'queued') && button('暂停', <Pause size={16} />, onToggle)}
        {t.status === 'paused' && button('继续', <Play size={16} />, onToggle)}
        {t.status === 'failed' && button('重试', <RotateCw size={16} />, onToggle)}
        {button('复制下载链接', <Copy size={16} />, onCopy)}
        {button('删除', <Trash2 size={16} />, onRemove)}
      </div>
    </li>
  )
}

export const VERIFIED = { ok: '校验通过', bad: '校验未通过' }

/** 还没开始传数据时，说明正在做什么 */
export function waiting(t: Task, live?: Live | null): string {
  if (live?.phase === 'merging') return t.kind === 'torrent' ? '正在保存文件…' : '正在合并文件…'
  if (live?.phase === 'converting') return '正在转换为 GIF…'
  if (live?.phase === 'subtitles') return '正在下载字幕…'
  if (live?.phase === 'checking') return '正在校验已下载的数据…'
  if (t.kind === 'video') return '正在解析视频…'
  if (t.kind !== 'torrent') return '正在连接…'
  if (live?.stalled) return '暂无可用的下载来源，正在继续查找…'
  return t.size ? '正在查找下载来源…' : '正在获取种子信息…'
}
const progress = (got: number, total: number | null): string =>
  total ? `${bytes(got)} / ${bytes(total)}（${Math.floor((got / total) * 100)}%）` : bytes(got)

/** 已经收完数据，正在合并或转换 */
export const processing = (live?: Live | null): boolean => live?.phase === 'merging' || live?.phase === 'converting'
/** 正在收到数据 */
export const moving = (live?: Live | null): boolean => live?.phase === 'downloading' && !live.stalled

/** 还没下载的各段：[起点, 终点, 左侧是否有线程正在推进] */
function gaps(live: Live | undefined, ratio: number): [number, number, boolean][] {
  if (!live?.segments.length) return [[ratio, 1, false]]
  const out: [number, number, boolean][] = []
  let at = 0
  let open = false
  for (const [a, b, p] of [...live.segments].sort((x, y) => x[0] - y[0])) {
    if (a > at + 1e-9) out.push([at, a, open])
    at = Math.max(at, p)
    open = p < b
  }
  if (at < 1) out.push([at, 1, open])
  return out
}

interface ThreadsProps {
  live?: Live
  ratio: number
  /** 任务正在运行；还没开始收数据时显示等待的样子 */
  busy: boolean
  merging?: boolean
  /** 已完成，走满剩下的部分 */
  full?: boolean
  /** 出现时展开，而不是直接撑开这一行 */
  grow?: boolean
}

/** 每条线程各自推进自己那一段，能直接看出多线程在同时下载。底色是已下载的颜色，未下载的部分盖在上面，流动的光带因此只出现在已下载的部分。 */
export function Threads({ live, ratio, busy, merging, full, grow }: ThreadsProps) {
  const [grown] = useState(grow)
  /** 完成后已经没有实时数据，沿用最后一次的分段，才能从原来的位置走满 */
  const last = useRef(live)
  const shown = full ? (last.current ?? live) : live
  const cuts = useMemo(() => gaps(shown, ratio), [shown, ratio])
  /** 移动不到两三个像素时直接跳过去：看不出差别，却省下了每秒 60 次的重新排版 */
  const before = useRef<Map<number, number>>(new Map())
  const glide = useMemo(() => cuts.some(([from, to]) => from - (before.current.get(to) ?? from) > 0.003), [cuts])
  useEffect(() => {
    if (live) last.current = live
    before.current = new Map(cuts.map(([from, to]) => [to, from]))
  }, [live, cuts])
  const wait = busy && (live?.phase !== 'downloading' || !live.total)
  return (
    <div className="threads" data-wait={wait || undefined} data-flow={(busy && !wait && moving(live)) || undefined} data-glide={glide || undefined} data-full={full || undefined} data-grow={grown || undefined}
      role="progressbar" aria-valuenow={full ? 100 : Math.floor(ratio * 100)} aria-valuemin={0} aria-valuemax={100}>
      {!merging && cuts.map(([from, to, open]) => (
        <i key={to} data-open={(open && !full) || undefined} style={{ left: `${(full ? to : from) * 100}%`, right: `${(1 - to) * 100}%` }} />
      ))}
    </div>
  )
}

function RemoveDialog({ tasks, onClose, onConfirm }: { tasks: Task[]; onClose: () => void; onConfirm: (files: boolean) => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  const [files, setFiles] = useState(false)
  useEffect(() => {
    setFiles(false)
    if (!ref.current?.open) ref.current?.showModal()
  }, [tasks])
  const done = tasks.some((t) => t.status === 'done')
  return (
    <dialog ref={ref} className="small" onClose={() => setTimeout(onClose, 180)}>
      <form method="dialog" onSubmit={() => onConfirm(files)}>
        <h1>{tasks.length > 1 ? `删除所选的 ${tasks.length} 个任务？` : `删除“${tasks[0].name}”？`}</h1>
        {tasks.some((t) => t.status !== 'done') && <p>未完成的任务将被取消，已下载的数据也会一并删除。</p>}
        {done && (
          <label className="check">
            <input type="checkbox" checked={files} onChange={(e) => setFiles(e.target.checked)} />
            同时将已下载的文件移到{window.platform === 'darwin' ? '废纸篓' : '回收站'}
          </label>
        )}
        <footer>
          <button type="button" onClick={() => ref.current?.close()}>取消</button>
          <button className="danger" autoFocus>{done && !files ? '删除记录' : '删除'}</button>
        </footer>
      </form>
    </dialog>
  )
}

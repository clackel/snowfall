import { type FormEvent, type ReactNode, useEffect, useState } from 'react'
import { parseHash } from '@shared/hash'
import type { Live, Task } from '@shared/types'
import { bytes, host, remaining, speed, span, when } from './format'
import { Glyph, useMoment } from './motion'
import { moving as receiving, processing, Threads, VERIFIED, waiting } from './TaskList'

const TITLE: Record<Task['status'], string> = { queued: '等待下载', running: '正在下载', paused: '已暂停', done: '下载完成', failed: '下载失败' }

export function TaskDetail({ id, onTitle }: { id: string; onTitle: (s: string) => void }) {
  const [task, setTask] = useState<Task | null>(null)
  const [live, setLive] = useState<Live | null>(null)
  const [leaving, setLeaving] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  /** 正在填写的校验值；null 表示没有打开 */
  const [sum, setSum] = useState<string | null>(null)
  const [checking, setChecking] = useState(false)

  useEffect(() => {
    const load = async (): Promise<void> => {
      const t = await window.api.task(id)
      if (!t) return window.close() // 在主窗口里被删掉了
      setTask(t)
      if (t.status !== 'running') setLive(null)
    }
    void load()
    const offs = [
      window.api.onChanged(() => void load()),
      window.api.onLive((all) => {
        const mine = all.find((l) => l.id === id)
        if (mine) setLive(mine)
      })
    ]
    return () => offs.forEach((off) => off())
  }, [id])

  const moment = useMoment(task?.status)
  const received = live?.received ?? task?.received ?? 0
  const total = live?.total ?? task?.size ?? null
  const ratio = total ? Math.min(1, received / total) : 0
  const percent = total ? `${Math.floor(ratio * 100)}%` : ''
  useEffect(() => {
    if (!task) return
    onTitle(TITLE[task.status])
    // 任务栏上显示的名字
    document.title = [task.status === 'running' ? percent : TITLE[task.status], task.name].filter(Boolean).join(' · ')
  }, [task, percent])
  if (!task) return null

  const done = task.status === 'done'
  const busy = task.status === 'running' || task.status === 'queued'
  const moving = live?.phase === 'downloading'
  const torrent = task.kind === 'torrent'
  const secs = task.elapsedMs / 1000
  const drop = task.status === 'failed' ? '删除任务' : '取消下载'
  const act = async (fn: (id: string) => ReturnType<typeof window.api.openFile>): Promise<void> => {
    const r = await fn(id)
    if (r.ok) window.close()
    else setProblem(r.error)
  }
  const check = async (e: FormEvent): Promise<void> => {
    e.preventDefault()
    setChecking(true)
    setProblem(null)
    const r = await window.api.verify(id, sum ?? '')
    setChecking(false)
    if (r.ok) setSum(null)
    else setProblem(r.error)
  }
  const now =
    task.status === 'queued' ? (task.startAt ? `将于${when(task.startAt)} 自动开始` : '正在等待其他任务完成，稍后将自动开始')
    : task.status === 'failed' ? task.error
    : task.status === 'paused' ? ''
    : moving && live.stalled ? '暂无可用的下载来源，正在继续查找…'
    : moving ? speed(live.speed)
    : waiting(task, live)
  const line = (label: string, value: ReactNode) => <div><dt>{label}</dt><dd>{value}</dd></div>

  return (
    <div className="detail" data-status={task.status} data-moment={moment ?? undefined}>
      <div className="what">
        <Glyph category={task.category} falling={task.status === 'running' && receiving(live)} moment={moment} />
        <div className="body">
          <strong data-tip={task.name}>{task.name}</strong>
          <p className="meta"><span className="src">{host(task.pageUrl ?? task.url)}</span></p>
        </div>
        {!done && percent && <b className="percent">{percent}</b>}
      </div>
      <div>
        <Threads live={live ?? undefined} ratio={ratio} busy={task.status === 'running'} merging={processing(live)} full={done} />
        {!done && (
          <p className="pace">
            <span className={task.status === 'failed' ? 'bad' : moving ? 'now' : undefined} role={task.status === 'failed' ? 'alert' : undefined}>{now}</span>
            {moving && total && live.speed ? <span>{remaining((total - received) / live.speed)}</span> : null}
          </p>
        )}
      </div>
      <dl key={done ? 'done' : 'busy'}>
        {done ? line('文件大小', bytes(task.size)) : (total || received > 0) && line('已下载', total ? `${bytes(received)} / ${bytes(total)}` : bytes(received))}
        {done && secs > 0.5 && task.size ? line('下载用时', `${span(secs)}，平均 ${speed(task.size / secs)}`) : null}
        {busy && line(torrent ? '连接数' : '线程数', moving ? live.connections : '—')}
        {busy && torrent && line('上传速度', moving ? speed(live.upload ?? 0) : '—')}
        {done
          ? task.proxied ? line('连接方式', <span className="via">通过代理</span>) : null
          : busy && !torrent && line('连接方式', !moving ? '—' : live.proxied ? <span className="via">通过代理</span> : '直接连接')}
        {busy && moving && !live.resumable && line('断点续传', '不支持，暂停后需重新下载')}
        {task.verified && line('文件校验', <span className={task.verified === 'ok' ? 'good' : 'bad'}>{VERIFIED[task.verified]}{task.verified === 'bad' && '，内容与校验值不一致，文件可能已损坏'}</span>)}
        {done && task.note && line('说明', <span className="via">{task.note}</span>)}
        {line('保存位置', <span className="tail" data-tip={task.dir}><bdi>{task.dir}</bdi></span>)}
      </dl>
      {done && sum !== null && (
        <form className="sum" onSubmit={(e) => void check(e)}>
          <input aria-label="校验值" autoFocus spellCheck={false} placeholder="粘贴 MD5、SHA-1、SHA-256 或 SHA-512 校验值" value={sum} onChange={(e) => { setSum(e.target.value); setProblem(null) }} />
          <button disabled={checking || !parseHash(sum)}>{checking ? '正在核对…' : '核对'}</button>
        </form>
      )}
      {problem && <p className="hint bad" role="alert">{problem}</p>}
      {done ? (
        <footer key="done">
          {task.kind === 'file' && sum === null && <button className="quiet" onClick={() => setSum('')}>校验文件</button>}
          <button onClick={() => void act(window.api.reveal)}>打开所在文件夹</button>
          <button className="primary" autoFocus onClick={() => void act(window.api.openFile)}>{torrent ? '打开' : '打开文件'}</button>
        </footer>
      ) : leaving ? (
        <footer key="leaving">
          <span className="ask">已下载的数据将被删除。</span>
          <button autoFocus onClick={() => setLeaving(false)}>返回</button>
          <button className="danger" onClick={() => void window.api.remove([id], false).then(() => window.close())}>{drop}</button>
        </footer>
      ) : (
        <footer>
          <button className="quiet" onClick={() => setLeaving(true)}>{drop}</button>
          {task.status === 'queued' && <button onClick={() => void window.api.prioritize([id])}>{task.startAt ? '立即开始' : '优先下载'}</button>}
          {task.status === 'running' && <button data-tip="关闭此窗口，并在后台继续下载" aria-description="关闭此窗口，并在后台继续下载" onClick={() => window.close()}>后台下载</button>}
          {busy
            ? <button className="primary" onClick={() => void window.api.pause([id])}>暂停</button>
            : <button className="primary" onClick={() => void window.api.resume([id])}>{task.status === 'failed' ? '重试' : '继续'}</button>}
        </footer>
      )}
    </div>
  )
}

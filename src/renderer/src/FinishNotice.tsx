import { useEffect, useState } from 'react'
import type { PopupState } from '@shared/types'

const TEXT = {
  sleep: { title: '即将进入睡眠', effect: '此电脑将进入睡眠状态', now: '立即睡眠' },
  shutdown: { title: '即将关机', effect: '此电脑将关机，请保存其他程序中未保存的内容', now: '立即关机' },
  quit: { title: '即将退出', effect: 'Snowfall 将退出', now: '立即退出' }
}

/** 全部任务完成后的倒计时。计时在主进程里，这里只负责显示；关掉窗口就是取消 */
export function FinishNotice({ finish, onTitle }: { finish: NonNullable<PopupState['finish']>; onTitle: (s: string) => void }) {
  const text = TEXT[finish.action]
  const [left, setLeft] = useState(() => Math.max(0, finish.at - Date.now()))
  const [total] = useState(left)
  useEffect(() => {
    onTitle(text.title)
    document.title = text.title
    const t = setInterval(() => setLeft(Math.max(0, finish.at - Date.now())), 250)
    return () => clearInterval(t)
  }, [])
  return (
    <div className="detail">
      <div className="what">
        <div className="body">
          <strong>全部下载任务已完成</strong>
          <p>{text.effect}。</p>
          {finish.failed > 0 && <p className="bad">其中 {finish.failed} 个任务下载失败，可稍后在列表中重试。</p>}
        </div>
        <b className="percent" role="timer" aria-label="剩余秒数">{Math.ceil(left / 1000)}<small> 秒</small></b>
      </div>
      <div className="countdown"><i style={{ width: `${total ? (left / total) * 100 : 0}%` }} /></div>
      <footer>
        <button autoFocus onClick={() => window.close()}>取消</button>
        <button className="primary" onClick={() => void window.api.finishNow()}>{text.now}</button>
      </footer>
    </div>
  )
}

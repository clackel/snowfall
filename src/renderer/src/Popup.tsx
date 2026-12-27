import { useEffect, useRef, useState } from 'react'
import type { PopupState, Settings } from '@shared/types'
import { AddForm } from './AddForm'
import { FinishNotice } from './FinishNotice'
import { TaskDetail } from './TaskDetail'

/** 独立小窗口：先是新建下载，点开始后原地变成这个任务的详情，下完可以直接打开 */
export function Popup() {
  const ref = useRef<HTMLDivElement>(null)
  const [state, setState] = useState<PopupState | null>(null)
  const [settings, setSettings] = useState<Settings | null>(null)
  const [title, setTitle] = useState('')
  const ready = !!(state && settings)

  useEffect(() => {
    void window.api.popup().then(setState)
    void window.api.getSettings().then(setSettings)
    const key = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !e.isComposing) window.close()
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [])
  // 窗口高度跟着内容走
  useEffect(() => {
    if (!ready || !ref.current) return
    const el = ref.current
    const watch = new ResizeObserver(() => void window.api.fit(el.offsetHeight))
    watch.observe(el)
    return () => watch.disconnect()
  }, [ready])

  if (!state || !settings) return null
  return (
    <div ref={ref} className="popup">
      <h1 className="drag">{title}</h1>
      {state.finish ? (
        <FinishNotice finish={state.finish} onTitle={setTitle} />
      ) : state.id ? (
        <TaskDetail id={state.id} onTitle={setTitle} />
      ) : (
        <AddForm initial={state.text} trouble={state.problem} found={state.found} settings={settings} onTitle={setTitle} onAdded={(id) => setState({ ...state, id })} />
      )}
    </div>
  )
}

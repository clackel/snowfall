import { Check } from 'lucide-react'
import { Component, type ComponentProps, createRef, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Category, Task } from '@shared/types'
import { CATEGORY_ICON, type Icon } from './icons'

// 动效取自图标的“雪落”：新出现的内容从上方落下，持续播放的只有下载中的雪点和进度光带。
// 样式里的动效由 styles.css 末尾统一按系统的“减弱动态效果”关闭，这里用脚本播放的要自己判断。
const reduced = matchMedia('(prefers-reduced-motion: reduce)')
const EASE = 'cubic-bezier(.22, 1, .36, 1)'

/** 任务刚结束的那一小段时间返回结果，之后回到 null。打开时就已经结束的任务不算。 */
export function useMoment(status: Task['status'] | undefined): 'done' | 'failed' | null {
  const [seen, setSeen] = useState(status)
  const [moment, setMoment] = useState<'done' | 'failed' | null>(null)
  if (seen !== status) {
    setSeen(status)
    setMoment(seen && (status === 'done' || status === 'failed') ? status : null)
  }
  useEffect(() => {
    if (!moment) return
    const t = setTimeout(() => setMoment(null), 1800)
    return () => clearTimeout(t)
  }, [moment])
  return moment
}

/** 内容消失后再保留一会儿，留出退场的时间 */
export function useLinger<T>(value: T | null, ms: number): T | null {
  const [last, setLast] = useState(value)
  useEffect(() => {
    if (value !== null) return setLast(value)
    const t = setTimeout(() => setLast(null), ms)
    return () => clearTimeout(t)
  }, [value, ms])
  return value ?? last
}

/** 文件类型图标：下载中有雪点落下，完成时蓝色从底部积满并画出对勾 */
export function Glyph({ category, falling, moment }: { category: Category; falling?: boolean; moment?: 'done' | 'failed' | null }) {
  const Icon = CATEGORY_ICON[category]
  return (
    <div className="glyph" data-cat={category} data-falling={falling || undefined} data-moment={moment ?? undefined}>
      {falling && <i className="snow" />}
      <Icon size={18} strokeWidth={1.7} />
      {moment === 'done' && <span className="landed"><Check size={20} strokeWidth={2.6} /></span>}
    </div>
  )
}

interface NavProps {
  label: string
  icon: Icon
  current: boolean
  count?: number
  tone?: string
  /** 数量增加时图标也动一下 */
  lively?: boolean
  onOpen: () => void
}

/** 侧边栏的一项。选中的底色由 Pill 负责，这里只管图标和数字。 */
export function NavItem({ label, icon: Glyph, current, count, tone, lively, onOpen }: NavProps) {
  const [seen, setSeen] = useState({ current, count })
  const [plays, setPlays] = useState(0)
  const [roll, setRoll] = useState<'up' | 'down' | undefined>()
  if (seen.current !== current || seen.count !== count) {
    const more = (count ?? 0) - (seen.count ?? 0)
    if (seen.count !== undefined && more) setRoll(more > 0 ? 'up' : 'down')
    if ((current && !seen.current) || (lively && seen.count !== undefined && more > 0)) setPlays(plays + 1)
    setSeen({ current, count })
  }
  return (
    <button className="nav" aria-current={current ? 'page' : undefined} onClick={onOpen}>
      <span key={plays} className="mark" data-play={plays > 0 || undefined}><Glyph size={16} strokeWidth={1.8} /></span>
      <span>{label}</span>
      {count !== undefined && <em className={tone}><span key={count} data-roll={roll}>{count || ''}</span></em>}
    </button>
  )
}

/** 侧边栏里唯一的选中底色，换选项时滑过去 */
export function Pill({ at }: { at: string }) {
  const ref = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    const el = ref.current!
    const side = el.parentElement!
    const place = (glide: boolean): void => {
      const target = side.querySelector<HTMLElement>('[aria-current]')
      if (!target) return
      el.style.transition = glide ? '' : 'none'
      el.style.translate = `0 ${target.offsetTop}px`
    }
    place(!!el.style.translate)
    // 窗口高度变化时底部的几项会移动，底色直接跟上；刚开始观察时的那一次回调不算
    let first = true
    const watch = new ResizeObserver(() => {
      if (!first) place(false)
      first = false
    })
    watch.observe(side)
    return () => watch.disconnect()
  }, [at])
  return <i ref={ref} className="pill" />
}

type Before = Map<string, { el: HTMLElement; box: DOMRect }>
interface RowsProps extends ComponentProps<'ul'> {
  /** 各行的 id，依次排列 */
  order: string
  /** 变了就说明在搜索，直接换内容，不逐行播放 */
  text: string
}

/**
 * 任务列表：打开时各行依次落下；有任务加入时从上方落入，被移除的淡出，其余各行滑到新位置。
 * 要在内容更新之前量好各行的位置，只有类组件的 getSnapshotBeforeUpdate 能做到。
 */
export class Rows extends Component<RowsProps> {
  private ref = createRef<HTMLUListElement>()

  private rows(): HTMLElement[] {
    return [...this.ref.current!.querySelectorAll<HTMLElement>(':scope > [data-id]')]
  }
  private play(el: HTMLElement, from: Keyframe, options: KeyframeAnimationOptions): void {
    el.animate([from, {}], { id: 'rows', easing: EASE, fill: 'backwards', ...options })
  }

  componentDidMount(): void {
    if (reduced.matches) return
    this.rows().slice(0, 14).forEach((el, i) => this.play(el, { opacity: 0, transform: 'translateY(-10px)' }, { duration: 320, delay: i * 18 }))
  }

  getSnapshotBeforeUpdate(prev: RowsProps): Before | null {
    if (prev.order === this.props.order || prev.text !== this.props.text || reduced.matches) return null
    return new Map(this.rows().map((el) => [el.dataset.id!, { el, box: el.getBoundingClientRect() }]))
  }

  componentDidUpdate(_prev: RowsProps, _state: unknown, before: Before | null): void {
    if (!before) return
    const ul = this.ref.current!
    const rows = this.rows()
    const now = new Set(rows.map((el) => el.dataset.id!))
    const added = rows.filter((el) => !before.has(el.dataset.id!))
    const gone = [...before].filter(([id]) => !now.has(id)).map(([, x]) => x)
    if (added.length + gone.length > 8) return // 一次变化太多，逐个播放只会显得乱

    const view = ul.getBoundingClientRect()
    const near = (top: number): boolean => top > view.top - 80 && top < view.bottom + 10
    const moves: [HTMLElement, number][] = []
    for (const el of rows) {
      const old = before.get(el.dataset.id!)
      if (!old) continue
      for (const a of el.getAnimations()) if (a.id === 'rows') a.cancel()
      const top = el.getBoundingClientRect().top
      if (near(top) || near(old.box.top)) moves.push([el, old.box.top - top])
    }
    // 已经往下滚动时，上方的增减由浏览器自动补偿滚动位置，看到的内容不会动
    const top = moves.find(([el]) => el.getBoundingClientRect().bottom > view.top)
    if (!(ul.scrollTop > 0 && top?.[1])) for (const [el, dy] of moves) if (dy) this.play(el, { transform: `translateY(${dy}px)` }, { duration: 340 })
    for (const el of added) this.play(el, { opacity: 0, transform: 'translateY(-22px)' }, { duration: 380 })

    for (const { el, box } of gone) {
      if (!near(box.top)) continue
      const ghost = el.cloneNode(true) as HTMLElement
      ghost.removeAttribute('data-id')
      ghost.inert = true
      ghost.classList.add('ghost')
      Object.assign(ghost.style, { top: `${box.top - view.top + ul.scrollTop}px`, left: `${box.left - view.left}px`, width: `${box.width}px` })
      ul.append(ghost)
      ghost.animate([{}, { opacity: 0, transform: 'scale(.97)' }], { duration: 170, easing: 'ease-out', fill: 'forwards' }).onfinish = () => ghost.remove()
    }
  }

  render() {
    const { order: _order, text: _text, ...rest } = this.props
    return <ul ref={this.ref} {...rest} />
  }
}

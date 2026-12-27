import { ChevronDown } from 'lucide-react'
import { type KeyboardEvent, useEffect, useId, useRef, useState } from 'react'
import { clock, parseClock } from '@shared/time'

interface SelectProps<T extends string | number> {
  label: string
  value: T
  options: [T, string][]
  onChange: (v: T) => void
}

/** 下拉菜单。焦点一直留在按钮上，用 aria-activedescendant 告诉读屏软件当前停在哪一项。 */
export function Select<T extends string | number>({ label, value, options, onChange }: SelectProps<T>) {
  const id = useId()
  const button = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLUListElement>(null)
  const typed = useRef({ text: '', at: 0 })
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(0)
  const current = options.findIndex(([v]) => v === value)

  useEffect(() => {
    if (!open) return
    const hide = (): void => list.current?.hidePopover()
    window.addEventListener('blur', hide)
    return () => window.removeEventListener('blur', hide)
  }, [open])
  useEffect(() => {
    if (open) list.current?.children[active]?.scrollIntoView({ block: 'nearest' })
  }, [open, active])

  const choose = (i: number): void => {
    list.current?.hidePopover()
    if (i !== current) onChange(options[i][0])
  }
  /** 连续输入几个字，跳到以它们开头的选项 */
  const jump = (key: string): void => {
    const now = Date.now()
    typed.current = { text: now - typed.current.at > 700 ? key : typed.current.text + key, at: now }
    const i = options.findIndex(([, text]) => text.toLowerCase().startsWith(typed.current.text.toLowerCase()))
    if (i >= 0) setActive(i)
  }
  const key = (e: KeyboardEvent): void => {
    if (e.metaKey || e.ctrlKey || e.altKey) return
    const last = options.length - 1
    if (!open) {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
      e.preventDefault()
      return list.current?.showPopover({ source: button.current! })
    }
    if (e.key === 'Tab') return list.current?.hidePopover()
    if (e.key === 'ArrowDown') setActive(Math.min(last, active + 1))
    else if (e.key === 'ArrowUp') setActive(Math.max(0, active - 1))
    else if (e.key === 'Home') setActive(0)
    else if (e.key === 'End') setActive(last)
    else if (e.key === 'Enter' || e.key === ' ') choose(active)
    else if (e.key.length === 1) jump(e.key)
    else return
    e.preventDefault()
  }
  return (
    <>
      <button
        ref={button} type="button" className="select" role="combobox" popoverTarget={id} onKeyDown={key}
        aria-label={label} aria-haspopup="listbox" aria-expanded={open} aria-controls={id} aria-activedescendant={open ? `${id}-${active}` : undefined}
      >
        <span>{options[current]?.[1]}</span><ChevronDown size={14} strokeWidth={2.2} />
      </button>
      <ul
        ref={list} id={id} className="menu" role="listbox" aria-label={label} popover="auto"
        onBeforeToggle={(e) => { if (e.newState === 'open') setActive(Math.max(0, current)) }}
        onToggle={(e) => setOpen(e.newState === 'open')}
      >
        {options.map(([v, text], i) => (
          <li key={v} id={`${id}-${i}`} role="option" aria-selected={i === current} data-active={i === active || undefined}
            onPointerMove={() => setActive(i)} onPointerDown={(e) => e.preventDefault()} onClick={() => choose(i)}>{text}</li>
        ))}
      </ul>
    </>
  )
}

/** 填写时刻，例如 23:00，也可以输入 2300。上下方向键每次调整 5 分钟 */
export function TimeField({ label, value, disabled, onChange }: { label: string; value: number; disabled?: boolean; onChange: (minutes: number) => void }) {
  const [text, setText] = useState(clock(value))
  useEffect(() => setText(clock(value)), [value])
  const commit = (): void => {
    const next = parseClock(text)
    setText(clock(next ?? value)) // 填错了就恢复原来的
    if (next !== null && next !== value) onChange(next)
  }
  return (
    <input
      className="time" inputMode="numeric" aria-label={label} maxLength={5} disabled={disabled} value={text}
      onFocus={(e) => e.currentTarget.select()} onBlur={commit}
      onChange={(e) => {
        if (!/^[\d:：\s]*$/.test(e.target.value)) return
        setText(e.target.value)
        // 填完整了马上生效，不用等离开输入框
        const next = /^\d{2}[:：]?\d{2}$/.test(e.target.value) ? parseClock(e.target.value) : null
        if (next !== null && next !== value) onChange(next)
      }}
      onKeyDown={(e) => {
        const by = { ArrowUp: 5, ArrowDown: -5 }[e.key]
        if (!by) return
        e.preventDefault()
        onChange(((parseClock(text) ?? value) + by + 1440) % 1440)
      }}
    />
  )
}

/** 整个窗口共用的提示框：给元素写上 data-tip 就会显示；内容和提示相同且没有被截断时不显示。 */
export function Tooltip() {
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = box.current!
    let timer = 0
    let host: HTMLElement | null = null
    const hide = (): void => {
      clearTimeout(timer)
      host = null
      if (el.matches(':popover-open')) el.hidePopover()
    }
    const show = (target: HTMLElement): void => {
      const tip = target.dataset.tip
      const clipped = target.scrollWidth > target.clientWidth || target.scrollHeight > target.clientHeight + 2
      if (!tip || !target.isConnected || (target.textContent === tip && !clipped)) return
      el.textContent = tip
      el.showPopover({ source: target })
    }
    const enter = (e: Event): void => {
      const next = (e.target as Element).closest?.<HTMLElement>('[data-tip]') ?? null
      if (next === host) return
      hide()
      if (!next || (e.type === 'focusin' && !next.matches(':focus-visible'))) return
      host = next
      timer = window.setTimeout(() => show(next), 450)
    }
    const on = { pointerover: enter, focusin: enter, focusout: hide, pointerdown: hide, keydown: hide, wheel: hide, blur: hide }
    for (const [name, fn] of Object.entries(on)) window.addEventListener(name, fn, { passive: true })
    document.documentElement.addEventListener('pointerleave', hide)
    return () => {
      hide()
      for (const [name, fn] of Object.entries(on)) window.removeEventListener(name, fn)
      document.documentElement.removeEventListener('pointerleave', hide)
    }
  }, [])
  return <div ref={box} className="tip" role="tooltip" popover="manual" />
}

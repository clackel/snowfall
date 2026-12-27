// 鼠标移到网页视频上时，在右上角显示“使用 Snowfall 下载”。样式和按钮都放在隔离的容器里，不影响网页，网页也碰不到。
(() => {
  const MIN_WIDTH = 240
  const MIN_HEIGHT = 135
  /** 移开后过一会儿再收起，免得去点按钮的路上就消失了 */
  const LINGER = 700
  const CSS = `
    :host { all: initial; }
    .box { position: fixed; z-index: 2147483647; display: grid; justify-items: end; gap: 6px; font: 13px/1.5 -apple-system, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei UI', sans-serif; user-select: none; opacity: 0; translate: 0 -4px; pointer-events: none; transition: opacity .15s, translate .2s cubic-bezier(.22, 1, .36, 1); }
    .box[data-on] { opacity: 1; translate: none; pointer-events: auto; }
    .bar { display: flex; height: 32px; border-radius: 7px; overflow: hidden; background: #1f6fe0; color: #fff; box-shadow: 0 4px 14px #0005; }
    button { all: unset; box-sizing: border-box; display: flex; align-items: center; gap: 7px; padding: 0 11px; white-space: nowrap; cursor: default; }
    button:hover { background: #0002; }
    button:focus-visible { box-shadow: inset 0 0 0 2px #fff; }
    .close { padding: 0 9px; border-left: 1px solid #fff3; }
    svg { display: block; flex: none; fill: none; stroke: currentColor; stroke-width: 2.4; stroke-linecap: round; stroke-linejoin: round; }
    svg circle { fill: currentColor; stroke: none; }
    .list { width: 280px; max-height: 240px; overflow-y: auto; box-sizing: border-box; padding: 5px; border-radius: 9px; background: light-dark(#fff, #202835); color: light-dark(#16202f, #e6ecf4); color-scheme: light dark; box-shadow: 0 8px 26px #0006; }
    .list:empty { display: none; }
    .list button { display: grid; gap: 0; width: 100%; padding: 6px 9px; border-radius: 6px; }
    .list button:hover { background: light-dark(#e9f0f9, #303d52); }
    .list button:focus-visible { box-shadow: inset 0 0 0 2px #1f6fe0; }
    .list b { overflow: hidden; text-overflow: ellipsis; font-weight: 500; }
    .list small { color: light-dark(#586579, #97a4b8); font-size: 12px; }
    @media (prefers-reduced-motion: reduce) { .box { transition: none; } }`
  const LABEL = '使用 Snowfall 下载'
  const SVG = 'http://www.w3.org/2000/svg'

  let enabled = true
  let dismissed = false
  let host = null
  let ui = null
  let video = null
  let timer = 0
  let checked = 0
  let starting = false

  const el = (tag, props = {}, ...children) => {
    const node = Object.assign(document.createElement(tag), props)
    node.append(...children)
    return node
  }
  const icon = (size, box, ...shapes) => {
    const svg = document.createElementNS(SVG, 'svg')
    for (const [k, v] of Object.entries({ width: size, height: size, viewBox: box })) svg.setAttribute(k, v)
    for (const [tag, attrs] of shapes) {
      const s = document.createElementNS(SVG, tag)
      for (const [k, v] of Object.entries(attrs)) s.setAttribute(k, v)
      svg.append(s)
    }
    return svg
  }

  /**
   * X 的时间线上有很多条推文，网页地址说明不了是哪一条。发布时间就是推文自己的链接；引用的推文不带链接，
   * 其中的视频按外层推文处理，解析时会一并找到。不是 X，或已经打开了推文，返回 undefined；找不到返回 null
   */
  function post(target) {
    if (!/^(?:www\.|mobile\.)?(?:x|twitter)\.com$/.test(location.hostname)) return undefined
    const links = [...(target?.closest('article')?.querySelectorAll('a[href*="/status/"]') ?? [])]
    const link = links.find((a) => a.querySelector('time')) ?? links[0]
    const path = /^\/[^/]+\/status\/\d+/.exec(link?.pathname ?? '')?.[0]
    if (path) return location.origin + path
    return /\/status\/\d+/.test(location.pathname) ? undefined : null
  }

  function build() {
    host = document.createElement('div')
    const root = host.attachShadow({ mode: 'closed' })
    const sheet = new CSSStyleSheet()
    sheet.replaceSync(CSS)
    root.adoptedStyleSheets = [sheet]
    const text = el('span', { textContent: LABEL })
    const main = el('button', { type: 'button' }, icon(15, '0 0 16 16', ['circle', { cx: 8, cy: 2, r: 1.3 }], ['circle', { cx: 8, cy: 6.6, r: 1.8 }], ['path', { d: 'M2.6 8.6 8 13.6l5.4-5' }]), text)
    const close = el('button', { type: 'button', className: 'close', title: '在此页面中隐藏', ariaLabel: '在此页面中隐藏' }, icon(10, '0 0 10 10', ['path', { d: 'M1.5 1.5l7 7M8.5 1.5l-7 7', 'stroke-width': 1.6 }]))
    const list = el('div', { className: 'list' })
    const box = el('div', { className: 'box' }, el('div', { className: 'bar' }, main, close), list)
    root.append(box)
    ui = { box, text, list }
    // 只认真实的点击，网页不能用脚本代替用户点
    const press = (node, fn) => node.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      if (e.isTrusted) fn()
    })
    press(main, choose)
    press(close, () => {
      dismissed = true
      hide()
    })
    ui.press = press
    box.addEventListener('pointerenter', () => clearTimeout(timer))
    box.addEventListener('pointerleave', later)
  }

  function say(text, ms) {
    ui.text.textContent = text
    if (ms) setTimeout(() => { ui.text.textContent = LABEL }, ms)
  }

  async function choose() {
    if (ui.list.childElementCount) return ui.list.replaceChildren()
    const ask = (type) => chrome.runtime.sendMessage({ type }).catch(() => null)
    if (starting) return void ask('wake') // 刚才没有允许打开，再询问一次
    const page = post(video) // 启动 Snowfall 期间可能会滚动网页，先记下来
    if (page === null) return say('请先打开该推文，再点击下载', 3500)
    let found = await ask('offer')
    if (!found) return say('扩展已更新，请刷新此页面', 3500)
    if (!found.running) {
      starting = true
      say('正在启动 Snowfall…')
      const ok = await ask('wake')
      starting = false
      found = ok && (await ask('offer'))
      if (!found?.running) return say('未能启动 Snowfall，请手动启动后重试', 5000)
      say(LABEL)
    }
    if (found.items.length < 2) return take(found.items[0]?.url, page)
    ui.list.replaceChildren(...found.items.map((x) => {
      const row = el('button', { type: 'button', title: x.file }, el('b', { textContent: x.file }), el('small', { textContent: x.detail }))
      ui.press(row, () => take(x.url))
      return row
    }))
  }
  async function take(url, page) {
    ui.list.replaceChildren()
    const r = await chrome.runtime.sendMessage({ type: 'take', url, page }).catch(() => null)
    say(r?.ok ? '已发送到 Snowfall' : (r?.error ?? '发送失败，请重试').replace(/。$/, ''), 2500)
  }

  function place() {
    const r = video.getBoundingClientRect()
    if (!video.isConnected || r.bottom < 40 || r.top > innerHeight - 40) return hide()
    ui.box.style.top = `${Math.max(8, r.top + 10)}px`
    ui.box.style.right = `${Math.max(8, document.documentElement.clientWidth - r.right + 10)}px`
  }
  function show(target) {
    clearTimeout(timer)
    if (!host) build()
    // 有的网页会清空自己的内容，每次都确认还在；全屏时只有全屏元素里面的内容看得见
    const parent = document.fullscreenElement && document.fullscreenElement !== target ? document.fullscreenElement : document.documentElement
    if (host.parentNode !== parent) parent.append(host)
    if (video !== target) ui.list.replaceChildren()
    video = target
    place()
    if (video) ui.box.dataset.on = ''
  }
  function hide() {
    clearTimeout(timer)
    video = null
    if (!ui) return
    delete ui.box.dataset.on
    ui.list.replaceChildren()
  }
  const later = () => {
    clearTimeout(timer)
    if (starting) return // 要去浏览器的询问窗口里点允许，按钮先留着
    timer = setTimeout(hide, LINGER)
  }

  /** 播放器常在视频上面盖一层控制条，所以要看这个位置下面的所有元素。自动播放的短动图不算 */
  const under = (x, y) => document.elementsFromPoint(x, y).find((e) => {
    if (e.localName !== 'video') return false
    const r = e.getBoundingClientRect()
    return r.width >= MIN_WIDTH && r.height >= MIN_HEIGHT && !(e.loop && e.muted && e.duration < 30)
  })

  addEventListener('pointermove', (e) => {
    if (!enabled || dismissed || e.pointerType === 'touch' || e.timeStamp - checked < 120) return
    checked = e.timeStamp
    if (host && e.composedPath().includes(host)) return
    const target = under(e.clientX, e.clientY)
    if (target) show(target)
    else if (video) later()
  }, { capture: true, passive: true })
  addEventListener('scroll', () => { if (video) place() }, { capture: true, passive: true })
  document.documentElement.addEventListener('pointerleave', () => { if (video) later() })

  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (msg.type !== 'playlist') return
    fetch(msg.url, { signal: AbortSignal.timeout(5000) }).then((r) => (r.ok ? r.text() : null)).then(reply, () => reply(null))
    return true
  })
  chrome.storage.local.get({ button: true }).then((o) => { enabled = o.button })
  chrome.storage.onChanged.addListener((c) => {
    if (!c.button) return
    enabled = c.button.newValue
    if (!enabled) hide()
  })
})()

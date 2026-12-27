// Snowfall 只在本机 127.0.0.1 上监听，这里不会向任何外部服务器发送数据。
import { add, classify, describe, variants, visible } from './media.js'

const PORTS = [17653, 17654, 17655, 17656, 17657]
let known = null

async function post(port, path, body, timeout) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeout)
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

/** 找到 Snowfall 所在的端口；没打开就返回 null。带上网页地址时，还会告诉我们它是不是视频网站 */
async function connect(page) {
  for (const port of known ? [known, ...PORTS.filter((p) => p !== known)] : PORTS) {
    try {
      const pong = await post(port, '/ping', { page }, 800)
      if (pong.app === 'snowfall') {
        known = port
        return { port, ...pong }
      }
    } catch {
      // 这个端口上没有 Snowfall，试下一个
    }
  }
  known = null
  return null
}

// ── 启动 Snowfall ──────────────────────────────────────────

const NOT_STARTED = '未能启动 Snowfall，请手动启动后重试。'
let waking = null
/**
 * 请系统打开 Snowfall，等它就绪后返回连接信息。浏览器第一次会询问是否允许；
 * 用户拒绝时这里收不到通知，只能等到超时，所以再次点击时会重新询问，但只等一次。
 */
async function wake(tab) {
  await chrome.tabs.update(tab.id, { url: 'snowfall://open' })
  const until = Date.now() + 30_000
  waking ??= (async () => {
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, 400))
      await chrome.runtime.getPlatformInfo() // 后台程序空闲 30 秒会被浏览器停掉，调用一次接口就重新计时
      const app = await connect()
      if (app) return app
    }
    return null
  })().finally(() => { waking = null })
  return (await waking) && connect(tab.url)
}
/** 连接 Snowfall，没有运行就先启动 */
const reach = async (tab) => (await connect(tab.url)) ?? wake(tab).catch(() => null)

const options = () => chrome.storage.local.get({ enabled: true, minSize: 0, button: true })

/** 网址本身的 Cookie，加上同一主域名下的（视频站的接口常在子域名上） */
async function cookiesFor(url, wide) {
  const list = await chrome.cookies.getAll({ url })
  if (wide) {
    const parts = new URL(url).hostname.split('.')
    const keep = /^(com|net|org|gov|edu|co|ac|ne|or)$/.test(parts.at(-2)) ? 3 : 2
    list.push(...(await chrome.cookies.getAll({ domain: parts.slice(-keep).join('.') })))
  }
  const seen = new Map(list.map((c) => [`${c.domain}|${c.path}|${c.name}`, c]))
  return [...seen.values()].map(({ name, value, domain, path, secure, hostOnly, httpOnly, expirationDate }) => ({
    name, value, domain, path, secure, hostOnly, httpOnly, expirationDate
  }))
}

async function flash(text, color, title) {
  // 标签页自己的数字会盖住全局的，所以显示在当前标签页上，过一会儿再恢复
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
  if (!tab) return
  await chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color })
  await chrome.action.setBadgeText({ tabId: tab.id, text })
  if (title) await chrome.action.setTitle({ tabId: tab.id, title })
  setTimeout(async () => {
    await paint(tab.id, visible((await read(tab.id)).items))
    if (title) await chrome.action.setTitle({ tabId: tab.id, title: '' }).catch(() => {})
  }, title ? 8000 : 2500)
}

// ── 接管下载 ─────────────────────────────────────────────

async function takeover(item) {
  const { enabled, minSize } = await options()
  if (!enabled) return false
  const size = item.totalBytes > 0 ? item.totalBytes : item.fileSize
  if (size > 0 && size < minSize) return false
  const app = await connect()
  if (!app?.takeover) return false
  const url = item.finalUrl || item.url
  const reply = await post(
    app.port,
    '/download',
    {
      url,
      filename: item.filename,
      mime: item.mime,
      size: size > 0 ? size : undefined,
      referrer: item.referrer,
      userAgent: navigator.userAgent,
      cookies: await cookiesFor(url, false)
    },
    10_000
  )
  return reply.accepted
}

chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  // 网页内存里生成的文件（blob:、data:）和无痕窗口的下载，都留给浏览器
  if (!/^https?:/.test(item.finalUrl || item.url) || item.incognito || item.byExtensionId) return
  takeover(item)
    .catch(() => false)
    .then(async (taken) => {
      // 只有 Snowfall 确认能下，才取消浏览器这边的；否则浏览器照常下载
      if (taken) {
        await chrome.downloads.cancel(item.id).catch(() => {})
        await chrome.downloads.erase({ id: item.id }).catch(() => {})
        flash('✓', '#1f6fe0')
      }
      suggest()
    })
  return true
})

// ── 发送页面或链接，在 Snowfall 里打开“新建下载” ────────────────────

async function send(tab, url, referrer, title) {
  const app = await reach(tab)
  if (!app) return { ok: false, error: NOT_STARTED }
  try {
    const cookies = /^https?:/.test(url) ? await cookiesFor(url, title === undefined) : [] // 磁力链接不属于任何网站
    await post(app.port, '/page', { url, referrer, title, userAgent: navigator.userAgent, cookies }, 5000)
    return { ok: true }
  } catch {
    return { ok: false, error: '发送失败，请重试。' }
  }
}

// ── 发现网页里的视频 ──────────────────────────────────────

const EMPTY = { items: [] }
const slot = (tabId) => `media:${tabId}`
/** 后台程序随时会被浏览器停掉，所以存在会话存储里；关掉浏览器就清空 */
const read = async (tabId) => (await chrome.storage.session.get(slot(tabId)))[slot(tabId)] ?? EMPTY
let queue = Promise.resolve()
/** 读和写之间不能插进别的写入，否则会丢掉同时发现的视频 */
const change = (tabId, fn) => (queue = queue.then(async () => {
  const next = fn((await read(tabId)).items)
  await chrome.storage.session.set({ [slot(tabId)]: { items: next } })
  await paint(tabId, visible(next))
}).catch(() => {}))

async function paint(tabId, items) {
  await chrome.action.setBadgeBackgroundColor({ tabId, color: '#1f6fe0' }).catch(() => {})
  await chrome.action.setBadgeText({ tabId, text: items.length ? String(items.length) : '' }).catch(() => {})
}

const EVERYTHING = { urls: ['http://*/*', 'https://*/*'] }
chrome.webRequest.onBeforeRequest.addListener((r) => { if (r.tabId >= 0) change(r.tabId, () => []) }, { ...EVERYTHING, types: ['main_frame'] })
chrome.webRequest.onResponseStarted.addListener(
  async (r) => {
    const found = r.tabId >= 0 && classify(r)
    if (!found) return
    let first = false
    await change(r.tabId, (items) => {
      first = !items.some((x) => x.url === found.url)
      return add(items, { ...found, from: r.initiator })
    })
    if (!found.hls || !first) return // 下面的读取也会经过这里，只读一次
    // 看看它是不是主播放列表，是的话其中的各个清晰度就不用单独列出
    const parts = variants(await playlist(r), found.url)
    if (parts.length) await change(r.tabId, (items) => add(items, { ...found, from: r.initiator, parts }))
  },
  { ...EVERYTHING, types: ['media', 'xmlhttprequest', 'object', 'other'] },
  ['responseHeaders']
)
/** 很多网站只允许自己的网页读取播放列表，所以先请网页里的脚本来读；网页刚打开时脚本可能还没就绪，稍等再试 */
async function playlist({ url, tabId, frameId }) {
  for (const delay of [0, 1500]) {
    await new Promise((r) => setTimeout(r, delay))
    const text = await chrome.tabs.sendMessage(tabId, { type: 'playlist', url }, { frameId }).catch(() => null)
    if (text) return text
  }
  return fetch(url, { credentials: 'include', signal: AbortSignal.timeout(5000) }).then((x) => (x.ok ? x.text() : ''), () => '')
}
chrome.tabs.onRemoved.addListener((tabId) => (queue = queue.then(() => chrome.storage.session.remove(slot(tabId))).catch(() => {})))

/** 这个网页可以下载什么。认识的视频网站直接解析整页，那里抓到的多半是切碎的片段 */
async function offer(tab) {
  const app = await connect(tab.url)
  const items = app?.video ? [] : visible((await read(tab.id)).items)
  return { running: !!app, video: !!app?.video, items: items.map((x) => ({ url: x.url, ...describe(x) })) }
}
/** 视频服务器通常会检查来源：同一个网站给完整地址，别的网站（例如嵌在页面里的播放器）只给域名，和浏览器一致 */
async function take(url, tab) {
  const app = await reach(tab)
  if (!app) return { ok: false, error: NOT_STARTED }
  const item = !app.video && (await read(tab.id)).items.find((x) => x.url === url)
  if (!item) return send(tab, tab.url)
  const same = !item.from || item.from === 'null' || new URL(tab.url).origin === item.from
  return send(tab, item.url, same ? tab.url : `${item.from}/`, tab.title ?? '')
}

/** 时间线上某一条内容自己的地址，由网页里的脚本读出。只接受同一个网站的，免得把登录状态用到别处 */
const own = (page, tab) => (page && URL.canParse(page) && new URL(page).origin === new URL(tab.url).origin ? page : null)

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'link', title: '使用 Snowfall 下载链接', contexts: ['link'] })
    chrome.contextMenus.create({ id: 'media', title: '使用 Snowfall 下载', contexts: ['image', 'video', 'audio'] })
    chrome.contextMenus.create({ id: 'page', title: '使用 Snowfall 下载本页视频', contexts: ['page'] })
  })
})
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const src = /^https?:/.test(info.srcUrl ?? '') ? info.srcUrl : info.pageUrl // blob: 视频没有真实地址，改为解析整页
  const url = info.menuItemId === 'link' ? info.linkUrl : info.menuItemId === 'media' ? src : info.pageUrl
  if (!/^(https?|magnet):/i.test(url ?? '')) return
  if (!(await connect())) flash('…', '#1f6fe0')
  const r = await send(tab, url, url === info.pageUrl ? undefined : info.pageUrl)
  if (!r.ok) flash('!', '#c0322b', r.error)
})

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  const tab = async () => sender.tab ?? chrome.tabs.get(msg.tabId)
  const failed = () => reply({ ok: false, error: '发送失败，请重试。' })
  if (msg.type === 'status') connect().then((app) => reply(app))
  else if (msg.type === 'wake') tab().then(wake).then((app) => reply(!!app), () => reply(false))
  else if (msg.type === 'offer') tab().then(offer).then(reply, () => reply(null))
  else if (msg.type === 'take') tab().then((t) => (msg.url ? take(msg.url, t) : send(t, own(msg.page, t) ?? t.url))).then(reply, failed)
  return true
})

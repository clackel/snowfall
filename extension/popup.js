const $ = (id) => document.getElementById(id)
const say = (text, ok) => {
  $('status').textContent = text
  $('status').className = ok ? 'ok' : ''
}

const [options, app, [tab]] = await Promise.all([
  chrome.storage.local.get({ enabled: true, minSize: 0, button: true }),
  chrome.runtime.sendMessage({ type: 'status' }),
  chrome.tabs.query({ active: true, currentWindow: true })
])
$('enabled').checked = options.enabled
const size = document.querySelector(`[name=size][value="${Number(options.minSize)}"]`)
if (size) size.checked = true
$('button').checked = options.button
$('button').onchange = (e) => chrome.storage.local.set({ button: e.target.checked })
$('enabled').onchange = (e) => chrome.storage.local.set({ enabled: e.target.checked })
$('minSize').onchange = (e) => chrome.storage.local.set({ minSize: Number(e.target.value) })

const page = /^https?:/.test(tab?.url ?? '')
if (!app) say('Snowfall 未运行，文件由浏览器下载。下载视频时将自动启动 Snowfall。')
else if (!app.takeover) say('已连接，但 Snowfall 中的“接管浏览器下载”已关闭。')
else say('已连接到 Snowfall', true)
$('send').disabled = !page
const send = async (msg) => {
  if (!app) say('正在启动 Snowfall…', true)
  const r = await chrome.runtime.sendMessage(msg)
  say(r.ok ? '已发送，请在 Snowfall 中确认下载。' : r.error, r.ok)
}
$('send').onclick = () => {
  $('send').disabled = true
  void send({ type: 'take', tabId: tab.id })
}

const found = page && (await chrome.runtime.sendMessage({ type: 'offer', tabId: tab.id }))
if (found?.items.length) {
  $('found').hidden = false
  $('media').append(...found.items.map((x) => {
    const [button, name, detail] = ['button', 'b', 'small'].map((t) => document.createElement(t))
    name.textContent = button.title = x.file
    detail.textContent = x.detail
    button.append(name, detail)
    button.onclick = () => void send({ type: 'take', url: x.url, tabId: tab.id })
    return button
  }))
}

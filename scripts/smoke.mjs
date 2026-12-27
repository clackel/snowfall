// 发布前实际启动打包后的程序：版本正确、内置组件能运行、能下载文件并通过校验。使用临时目录，不影响已安装的 Snowfall
//   node scripts/smoke.mjs <程序路径>
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const PORT = 9229
const exe = resolve(process.argv[2])
const bin = join(dirname(exe), '../Resources/bin')
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const home = mkdtempSync(join(tmpdir(), 'snowfall-smoke-'))
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(what, seconds, fn) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await wait(250)) {
    const value = await fn().catch(() => null)
    if (value) return value
  }
  throw new Error(`等待超时：${what}`)
}

const file = randomBytes(8 << 20)
const server = createServer((q, s) => {
  const m = /bytes=(\d+)-(\d*)/.exec(q.headers.range ?? '')
  const a = m ? Number(m[1]) : 0
  const b = m?.[2] ? Number(m[2]) : file.length - 1
  s.writeHead(m ? 206 : 200, { 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Content-Length': b - a + 1, ...(m && { 'Content-Range': `bytes ${a}-${b}/${file.length}` }) })
  s.end(q.method === 'HEAD' ? undefined : file.subarray(a, b + 1))
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const app = spawn(exe, [`--remote-debugging-port=${PORT}`], { env: { ...process.env, SNOWFALL_USER_DATA: home }, stdio: 'ignore' })
let failed = false
try {
  for (const [name, args] of [['ffmpeg', ['-version']], ['yt-dlp/yt-dlp_macos', ['--version']]]) {
    console.log(execFileSync(join(bin, name), args, { encoding: 'utf8' }).split('\n')[0])
  }
  const page = await until('主窗口', 60, async () => (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()).find((x) => x.url.endsWith('#main')))
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((r, j) => Object.assign(ws, { onopen: r, onerror: j }))
  let id = 0
  const call = (expression) => new Promise((r) => {
    const n = ++id
    ws.addEventListener('message', function on(e) {
      const m = JSON.parse(e.data)
      if (m.id !== n) return
      ws.removeEventListener('message', on)
      r(m.result?.result?.value)
    })
    ws.send(JSON.stringify({ id: n, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }))
  })
  const info = await until('程序就绪', 30, () => call('window.api.info()'))
  if (info.version !== version) throw new Error(`版本是 ${info.version}，应为 ${version}`)
  await call(`window.api.setSettings(${JSON.stringify({ dir: home, proxyMode: 'none', notify: false, sortIntoFolders: false })})`)
  const item = { url: `http://127.0.0.1:${server.address().port}/test.bin`, kind: 'file', name: 'test.bin', size: file.length, hash: createHash('sha256').update(file).digest('hex') }
  await call(`window.api.add(${JSON.stringify([item])})`)
  const task = await until('下载完成', 30, async () => (await call('window.api.query({})')).items.find((t) => t.status === 'done' || t.status === 'failed'))
  if (task.status !== 'done' || task.verified !== 'ok' || !existsSync(join(home, 'test.bin'))) throw new Error(`下载失败：${task.error ?? task.verified}`)
  console.log(`Snowfall ${info.version} 启动和下载正常`)
} catch (e) {
  failed = true
  console.error(e)
} finally {
  app.kill('SIGKILL')
  server.close()
  server.closeAllConnections()
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}
process.exit(failed ? 1 : 0)

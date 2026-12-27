import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { describeError } from '../src/main/engine/errors'
import { Updates } from '../src/main/updates'

let server: http.Server
let base: string
let asked: string[]
/** 发布页的回应：跳转到哪里，或者返回什么状态 */
let reply: { status: number; location?: string }

beforeEach(async () => {
  asked = []
  server = http.createServer((q, s) => {
    asked.push(`${q.method} ${q.url}`)
    s.writeHead(reply.status, reply.location ? { Location: reply.location } : {}).end()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/releases`
})
afterEach(() => {
  server.closeAllConnections()
  server.close()
})

const found = vi.fn()
const make = (current: string): Updates => {
  found.mockClear()
  return new Updates({ current, router: { route: async () => [null] }, found, releases: base })
}
const release = (version: string): void => void (reply = { status: 302, location: `${base}/tag/v${version}` })
const failure = (u: Updates): Promise<string> => u.check().then(() => '没有报错', describeError)

describe('检查更新', () => {
  it('发现新版本：给出版本号和下载页面，只请求一次，不打开跳转后的页面', async () => {
    release('1.10.0')
    const u = make('1.9.2')
    expect(await u.check()).toBe('1.10.0')
    expect(u.latest).toBe('1.10.0')
    expect(u.page).toBe(`${base}/tag/v1.10.0`)
    expect(found).toHaveBeenCalledWith('1.10.0')
    expect(asked).toEqual(['GET /releases/latest'])
  })

  it('版本相同，或者本机的更新：不提示', async () => {
    for (const current of ['1.4.0', '1.4.1', '2.0.0']) {
      release('1.4.0')
      const u = make(current)
      expect(await u.check()).toBeNull()
      expect(u.latest).toBeNull()
      expect(found).not.toHaveBeenCalled()
    }
  })

  it('还没有发布过、跳转到不认识的地址、服务器出错：说明原因，不当作有新版本', async () => {
    const u = make('1.0.0')
    reply = { status: 302, location: base }
    expect(await failure(u)).toBe('更新服务器返回的版本信息无效，请稍后重试。')
    reply = { status: 302, location: `${base}/tag/v9.9.9/../../evil` }
    expect(await failure(u)).toBe('更新服务器返回的版本信息无效，请稍后重试。')
    reply = { status: 503 }
    expect(await failure(u)).toBe('无法访问更新服务器（HTTP 503），请稍后重试。')
    expect(u.latest).toBeNull()
    expect(found).not.toHaveBeenCalled()
  })

  it('检查失败时，保留之前查到的新版本', async () => {
    release('1.4.0')
    const u = make('1.3.2')
    await u.check()
    reply = { status: 500 }
    await failure(u)
    expect(u.latest).toBe('1.4.0')
  })

  it('自动检查：关闭时不连接；失败后会再试；成功后当天不再检查', async () => {
    release('1.4.0')
    let on = false
    const u = make('1.3.2')
    u.schedule(() => on, 10, 40)
    await new Promise((r) => setTimeout(r, 150))
    expect(asked).toHaveLength(0)
    reply = { status: 503 }
    on = true
    await vi.waitFor(() => expect(asked.length).toBeGreaterThan(1), 2000)
    release('1.4.0')
    await vi.waitFor(() => expect(u.latest).toBe('1.4.0'), 2000)
    const count = asked.length
    await new Promise((r) => setTimeout(r, 200))
    expect(asked).toHaveLength(count)
    expect(found).toHaveBeenCalledTimes(1)
    u.stop()
  })
})

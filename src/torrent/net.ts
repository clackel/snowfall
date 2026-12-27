import { execFile } from 'node:child_process'
import dgram from 'node:dgram'
import dns from 'node:dns'
import net from 'node:net'
import os from 'node:os'

/**
 * 代理软件开了 TUN（虚拟网卡）模式后，电脑上所有流量都会先进代理，BT 会把代理流量很快用完。
 * 所以这里把本进程的连接都绑到真实网卡上，域名也直接向真实网络的 DNS 查，不经过虚拟网卡。
 * 电脑没有虚拟网卡时什么都不改，完全按系统默认的来。
 */
interface Exit {
  v4: string
  v6: string | null
  resolver: dns.promises.Resolver
}
type Address = os.NetworkInterfaceInfo & { name: string }
let exit: Exit | null = null
let loopback = false

const original = { connect: net.Socket.prototype.connect, bind: dgram.Socket.prototype.bind, lookup: dns.lookup }
/** 用来查系统默认路由的，不能被绑到指定网卡 */
const plain = new WeakSet<dgram.Socket>()

const fail = (code: string, message = code): NodeJS.ErrnoException => Object.assign(new Error(message), { code })
const isLocal = (host: string): boolean => /^(localhost$|127\.|0\.|::1?$|::ffff:127\.)/i.test(host)
const PUBLIC_DNS = ['223.5.5.5', '119.29.29.29']

type LookupBack = (e: Error | null, address?: string | dns.LookupAddress[], family?: number) => void
function lookup(host: string, options: unknown, cb?: LookupBack): void {
  if (typeof options === 'function') return lookup(host, {}, options as LookupBack)
  const o = (typeof options === 'number' ? { family: options } : (options ?? {})) as dns.LookupOptions
  const done: LookupBack = (e, address, family) => {
    const list = Array.isArray(address) ? address.map((a) => a.address) : [address ?? '']
    // 种子里的地址可以随便写，不能让它借机访问本机上的其他服务
    if (!e && !loopback && list.some(isLocal)) return cb!(fail('EACCES'))
    cb!(e, address, family)
  }
  if (!exit || net.isIP(host)) return void original.lookup(host, o as dns.LookupAllOptions, done as never)
  if (o.family === 6 || o.family === 'IPv6') return process.nextTick(done, fail('ENOTFOUND'))
  exit.resolver.resolve4(host).then(
    (list) => (o.all ? done(null, list.map((address) => ({ address, family: 4 }))) : done(null, list[0], 4)),
    () => done(fail('ENOTFOUND'))
  )
}

function connect(this: net.Socket, ...args: unknown[]): net.Socket {
  if (typeof args[0] !== 'object') args = [{ port: args[0], host: typeof args[1] === 'string' ? args[1] : undefined }, args.find((a) => typeof a === 'function')]
  const o = (Array.isArray(args[0]) ? args[0][0] : args[0]) as net.TcpNetConnectOpts & { path?: string }
  const host = o.host ?? 'localhost'
  if (!o.path) {
    let problem: Error | null = null
    if (isLocal(host)) problem = loopback ? null : fail('EACCES')
    else if (exit) {
      if (net.isIPv6(host)) {
        if (exit.v6) o.localAddress = exit.v6
        else problem = fail('ENETUNREACH')
      } else Object.assign(o, { localAddress: exit.v4, family: 4, autoSelectFamily: false })
    }
    if (problem) {
      process.nextTick(() => this.destroy(problem))
      return this
    }
    o.lookup = lookup as net.LookupFunction
  }
  return original.connect.apply(this, args as never)
}

function bind(this: dgram.Socket, ...args: unknown[]): dgram.Socket {
  if (!exit || plain.has(this)) return original.bind.apply(this, args as never)
  const [port, address] = args
  const o = port && typeof port === 'object' ? { ...port } : { port: typeof port === 'number' ? port : 0, address: typeof address === 'string' ? address : undefined }
  const cb = args.find((a) => typeof a === 'function') as (() => void) | undefined
  return original.bind.call(this, { ...o, address: (o as dgram.BindOptions).address || exit.v4 }, cb)
}

const TUNNEL = /^(utun|tun|tap|wg|ipsec|gif|stf)|clash|mihomo|^meta$|sing-?box|wintun|tap-windows|wireguard|tailscale|zerotier|openvpn/i
const VIRTUAL = /vmware|virtualbox|docker|vmnet|^bridge|^awdl|^llw|^anpi/i
const VM_MAC = /^(00:50:56|00:0c:29|00:15:5d|0a:00:27|08:00:27)/i
const fake = (ip: string): boolean => /^198\.1[89]\./.test(ip)
const lan = (ip: string): boolean => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)
export const isTunnel = (a: Address): boolean =>
  TUNNEL.test(a.name) || fake(a.address) ||
  // 虚拟网卡没有物理地址；拨号上网的也没有，但拿到的不是局域网地址
  (/^(00:){5}00$|^00:ff:/i.test(a.mac) && lan(a.address))
export const isReal = (a: Address): boolean =>
  a.family === 'IPv4' && !a.internal && !isTunnel(a) && !VIRTUAL.test(a.name) && !VM_MAC.test(a.mac) && !a.address.startsWith('169.254.')

const addresses = (): Address[] => Object.entries(os.networkInterfaces()).flatMap(([name, list]) => (list ?? []).map((a) => ({ ...a, name })))

/** 系统默认会从哪个地址出去。只是问一下路由表，不会真的发出数据 */
function outgoing(): Promise<string | null> {
  return new Promise((resolve) => {
    const s = dgram.createSocket({ type: 'udp4', lookup: original.lookup })
    plain.add(s)
    const end = (v: string | null): void => {
      s.close()
      resolve(v)
    }
    s.once('error', () => end(null))
    s.connect(53, PUBLIC_DNS[0], () => end(s.address().address))
  })
}

/** 这块网卡从路由器拿到的 DNS */
function dnsOf(name: string): Promise<string[]> {
  const [cmd, args] = process.platform === 'win32'
    ? ['netsh', ['interface', 'ipv4', 'show', 'dnsservers', `name=${name}`]]
    : ['/usr/sbin/ipconfig', ['getoption', name, 'domain_name_server']]
  return new Promise((resolve) => {
    execFile(cmd as string, args as string[], { timeout: 3000, windowsHide: true }, (_e, out) => {
      resolve((String(out ?? '').match(/\b\d{1,3}(\.\d{1,3}){3}\b/g) ?? []).filter((ip) => net.isIPv4(ip) && !isLocal(ip) && !fake(ip)))
    })
  })
}

async function describeExit(a: Address): Promise<Exit> {
  const resolver = new dns.promises.Resolver({ timeout: 2000, tries: 2 })
  resolver.setServers([...new Set([...(await dnsOf(a.name)), ...PUBLIC_DNS])])
  resolver.setLocalAddress(a.address)
  const v6 = addresses().find((x) => x.name === a.name && x.family === 'IPv6' && /^[23]/.test(x.address))
  return { v4: a.address, v6: v6?.address ?? null, resolver }
}

interface Situation {
  tunnel: boolean
  real: Address[]
  key: string
}
async function look(): Promise<Situation | null> {
  const from = await outgoing()
  if (!from) return null // 没有联网，等连上再说
  const all = addresses()
  const now = all.find((a) => a.address === from)
  const tunnel = !!now && isTunnel(now)
  const real = all.filter(isReal)
  return { tunnel, real, key: tunnel ? 'bind ' + real.map((a) => a.address).join() : 'default' }
}

/**
 * 接管本进程的网络出口。之后网络有变化（换 Wi-Fi、开关代理软件）时调用 changed，由主进程重启本进程。
 */
export async function setupNetwork(o: { direct: boolean; loopback: boolean }, changed: () => void): Promise<void> {
  loopback = o.loopback
  net.Socket.prototype.connect = connect as never
  dns.lookup = lookup as never
  if (!o.direct) return
  dgram.Socket.prototype.bind = bind as never
  const now = await look()
  if (now?.tunnel) {
    if (!now.real.length) throw new Error('未找到可直接连接的网络，无法在不使用代理的情况下进行 BT 下载。请检查网络连接，或在“设置 > 网络”中关闭“BT 下载不使用代理”。')
    const exits = await Promise.all(now.real.map(describeExit))
    // 同时连着好几个网络时，用真正能上网的那个
    exit = exits.length === 1 ? exits[0] : await Promise.any(exits.map((x) => x.resolver.resolve4('dht.transmissionbt.com').then(() => x))).catch(() => exits[0])
  }
  let key = now?.key
  let suspect = ''
  setInterval(async () => {
    const next = await look()
    if (!next) return
    if (!key && !next.tunnel) key = next.key // 启动时没联网，现在连上了，而且不需要绕开什么
    if (next.key === key) suspect = ''
    // 刚切换时地址可能还没稳定，连续两次一样才算数
    else if (suspect === next.key) changed()
    else suspect = next.key
  }, 5000).unref()
}
/** 正在用哪个出口，测试和排查时用 */
export const currentExit = (): string => (exit ? exit.v4 : 'default')

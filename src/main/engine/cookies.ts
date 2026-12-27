export interface Cookie {
  name: string
  value: string
  domain: string
  path: string
  secure?: boolean
  hostOnly?: boolean
  httpOnly?: boolean
  expires?: number
}

const matchDomain = (c: Cookie, host: string): boolean => {
  const d = c.domain.replace(/^\./, '').toLowerCase()
  return c.hostOnly ? host === d : host === d || host.endsWith('.' + d)
}
const matchPath = (c: Cookie, path: string): boolean =>
  path === c.path || (path.startsWith(c.path) && (c.path.endsWith('/') || path[c.path.length] === '/'))

/** 只挑出这个网址有权看到的 Cookie，跳转到别的域名时不会把登录信息带过去。 */
export function cookieHeader(jar: Cookie[], url: URL): string | undefined {
  const picked = jar.filter(
    (c) => matchDomain(c, url.hostname.toLowerCase()) && matchPath(c, url.pathname) && (!c.secure || url.protocol === 'https:')
  )
  return picked.length ? picked.map((c) => `${c.name}=${c.value}`).join('; ') : undefined
}

/** 记住跳转途中服务器下发的 Cookie（有些下载站靠它放行）。 */
export function storeSetCookie(jar: Cookie[], lines: string[] | undefined, url: URL): void {
  for (const line of lines ?? []) {
    const [pair, ...attrs] = line.split(';')
    const eq = pair.indexOf('=')
    if (eq < 1) continue
    const host = url.hostname.toLowerCase()
    const c: Cookie = { name: pair.slice(0, eq).trim(), value: pair.slice(eq + 1).trim(), domain: host, path: '/', hostOnly: true }
    for (const a of attrs) {
      const [k, v = ''] = a.trim().split('=')
      const key = k.toLowerCase()
      if (key === 'domain' && v) {
        const d = v.replace(/^\./, '').toLowerCase()
        if (host === d || host.endsWith('.' + d)) Object.assign(c, { domain: d, hostOnly: false })
      } else if (key === 'path' && v.startsWith('/')) c.path = v
      else if (key === 'secure') c.secure = true
    }
    const i = jar.findIndex((o) => o.name === c.name && o.domain === c.domain && o.path === c.path)
    if (i >= 0) jar[i] = c
    else jar.push(c)
  }
}

/** yt-dlp 的 --cookies 需要的 Netscape 格式。 */
export function toNetscape(jar: Cookie[]): string {
  const clean = (s: string): string => s.replace(/[\t\r\n]/g, '')
  const rows = jar.map((c) => {
    const domain = c.hostOnly ? c.domain.replace(/^\./, '') : '.' + c.domain.replace(/^\./, '')
    return [
      (c.httpOnly ? '#HttpOnly_' : '') + domain,
      c.hostOnly ? 'FALSE' : 'TRUE',
      c.path || '/',
      c.secure ? 'TRUE' : 'FALSE',
      String(Math.floor(c.expires ?? 0)),
      c.name,
      c.value
    ].map(clean).join('\t')
  })
  return '# Netscape HTTP Cookie File\n' + rows.join('\n') + '\n'
}

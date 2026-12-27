const B32 = 'abcdefghijklmnopqrstuvwxyz234567'
/** 磁力链接里的特征码，统一成 40 位十六进制小写；不是 BT 磁力链接返回 null */
export function magnetHash(url: string): string | null {
  const m = /^magnet:\?(?:[^#]*&)?xt(?:\.\d+)?=urn(?::|%3a)btih(?::|%3a)([0-9a-f]{40}|[a-z2-7]{32})(?=&|$)/i.exec(url)
  if (!m) return null
  const code = m[1].toLowerCase()
  if (code.length === 40) return code
  let bits = ''
  for (const c of code) bits += B32.indexOf(c).toString(2).padStart(5, '0')
  return bits.match(/.{4}/g)!.map((b) => parseInt(b, 2).toString(16)).join('')
}

const plain = (s: string): string => {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}
const values = (url: string, key: RegExp): string[] =>
  url.slice(url.indexOf('?') + 1).split('&').flatMap((p) => {
    const i = p.indexOf('=')
    return i > 0 && key.test(p.slice(0, i)) && p.length > i + 1 ? [plain(p.slice(i + 1))] : []
  })

/** 特征码固定放在最前面，方便按它查重 */
export function magnetOf(m: { hash: string; name?: string; trackers: string[]; seeds?: string[]; peers?: string[] }): string {
  const list = (key: string, items: string[] = []): string => items.map((v) => `&${key}=${encodeURIComponent(v)}`).join('')
  return `magnet:?xt=urn:btih:${m.hash}${m.name ? list('dn', [m.name]) : ''}${list('tr', m.trackers)}${list('ws', m.seeds)}${m.peers?.map((p) => `&x.pe=${p}`).join('') ?? ''}`
}
/** 网上复制来的磁力链接写法五花八门，整理成统一的样子；认不出来返回 null */
export function cleanMagnet(raw: string): string | null {
  const url = raw.replace(/&amp;/gi, '&')
  const hash = magnetHash(url)
  if (!hash) return null
  const unique = (key: RegExp): string[] => [...new Set(values(url, key))]
  return magnetOf({ hash, name: magnetName(url) ?? undefined, trackers: unique(/^tr(\.\d+)?$/i), seeds: unique(/^ws$/i), peers: unique(/^x\.pe$/i).filter((p) => /^[\w.[\]:-]+$/.test(p)) })
}
/** 磁力链接里自带的名称，不一定有 */
export const magnetName = (url: string): string | null => values(url.replace(/\+/g, '%20'), /^dn$/i)[0]?.trim() || null

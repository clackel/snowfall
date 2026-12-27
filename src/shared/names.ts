import { cleanMagnet } from './magnet'
import type { Category } from './types'

const EXT: Record<Exclude<Category, 'other'>, string> = {
  video: 'mp4 mkv webm mov avi wmv flv m4v ts mpg mpeg rmvb 3gp',
  audio: 'mp3 m4a flac wav aac ogg opus wma ape',
  image: 'jpg jpeg png gif webp bmp svg heic avif tif tiff ico psd',
  document: 'pdf doc docx xls xlsx ppt pptx txt md csv epub mobi azw3 rtf odt pages numbers key json xml',
  archive: 'zip rar 7z tar gz bz2 xz tgz zst iso',
  program: 'exe msi dmg pkg apk ipa deb rpm appimage msix jar'
}
const byExt = new Map(Object.entries(EXT).flatMap(([c, list]) => list.split(' ').map((e) => [e, c as Category])))

export const CATEGORY_LABEL: Record<Category, string> = {
  video: '视频', audio: '音乐', image: '图片', document: '文档', archive: '压缩包', program: '程序', other: '其他'
}

/** 子文件夹的名字和 IDM 保持一致，换电脑或两个软件一起用时不会多出一套。图片和其他文件 IDM 没有分类，直接放在下载目录里 */
const CATEGORY_FOLDER: Partial<Record<Category, string>> = {
  video: 'Video', audio: 'Music', document: 'Documents', archive: 'Compressed', program: 'Programs'
}
export function folderFor(base: string, category: Category): string {
  const folder = CATEGORY_FOLDER[category]
  if (!folder) return base
  const sep = base.includes('\\') ? '\\' : '/'
  return base.endsWith(sep) ? base + folder : base + sep + folder
}

export function categoryOf(name: string): Category {
  return byExt.get(name.split('.').pop()?.toLowerCase() ?? '') ?? 'other'
}

/** 视频任务按所选的画质或格式归类 */
export function mediaCategory(quality?: string | null): Category {
  return quality === 'mp3' || quality === 'm4a' ? 'audio' : quality === 'gif' ? 'image' : 'video'
}

/** 占地方最多的那一类，决定种子放进哪个分类文件夹 */
export function mainCategory(files: { path: string; size: number }[]): Category {
  const sizes = new Map<Category, number>()
  for (const f of files) sizes.set(categoryOf(f.path), (sizes.get(categoryOf(f.path)) ?? 0) + f.size)
  return [...sizes].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'other'
}

/** 去掉两个系统都不允许的字符，顺带挡住路径穿越。 */
export function safeName(raw: string, fallback = 'download'): string {
  let s = raw
    .normalize('NFC')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '')
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s)) s = '_' + s
  if (!s) s = fallback
  // 文件系统按字节限制 255，留出 “ (1)” 和临时后缀的余量
  const dot = s.lastIndexOf('.')
  const ext = dot > 0 && s.length - dot <= 12 ? s.slice(dot) : ''
  let stem = ext ? s.slice(0, dot) : s
  const bytes = (x: string): number => new TextEncoder().encode(x).length
  while (bytes(stem + ext) > 200) stem = [...stem].slice(0, -1).join('')
  return stem.trimEnd() + ext
}

export function splitExt(name: string): [string, string] {
  const m = /^(.+?)((?:\.tar)?\.[A-Za-z0-9]{1,10})$/.exec(name)
  return m ? [m[1], m[2]] : [name, '']
}

const MIME_EXT: Record<string, string> = {
  'application/pdf': 'pdf', 'application/zip': 'zip', 'application/x-zip-compressed': 'zip', 'application/gzip': 'gz',
  'application/x-7z-compressed': '7z', 'application/vnd.rar': 'rar', 'application/x-msdownload': 'exe',
  'application/x-apple-diskimage': 'dmg', 'application/vnd.android.package-archive': 'apk', 'application/json': 'json',
  'text/html': 'html', 'text/plain': 'txt', 'text/csv': 'csv', 'video/mp4': 'mp4', 'video/webm': 'webm',
  'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp'
}

/** HTTP 头里的非 ASCII 字节：先按 UTF-8，不行再按 GBK（国内老站常见）。 */
function decodeBytes(s: string): string {
  if (!/[\x80-\xff]/.test(s) || /[^\x00-\xff]/.test(s)) return s
  const bytes = Uint8Array.from(s, (c) => c.charCodeAt(0))
  for (const enc of ['utf-8', 'gb18030']) {
    try {
      return new TextDecoder(enc, { fatal: true }).decode(bytes)
    } catch {
      /* 换下一种编码 */
    }
  }
  return s
}
const unescape = (s: string): string => {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

export function nameFromDisposition(header: string | undefined): string | null {
  if (!header) return null
  const ext = /filename\*\s*=\s*([\w-]+)'[^']*'([^;]+)/i.exec(header)
  if (ext) {
    const raw = ext[2].trim().replace(/^"|"$/g, '')
    if (/^utf-?8$/i.test(ext[1])) return unescape(raw)
    try {
      const bytes = Uint8Array.from(raw.replace(/%([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))), (c) => c.charCodeAt(0))
      return new TextDecoder(ext[1]).decode(bytes)
    } catch {
      /* 编码名不认识，用普通 filename */
    }
  }
  const m = /filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]+))/i.exec(header)
  if (!m) return null
  const plain = m[1] !== undefined ? m[1].replace(/\\(["\\])/g, '$1') : m[2].trim()
  return unescape(decodeBytes(plain)) || null
}

export function pickName(url: string, disposition?: string, mime = ''): string {
  let name = nameFromDisposition(disposition)
  if (!name) {
    try {
      name = unescape(new URL(url).pathname.split('/').pop() ?? '')
    } catch {
      name = ''
    }
  }
  name = safeName(name)
  const ext = MIME_EXT[mime.split(';')[0].trim().toLowerCase()]
  if (ext && !splitExt(name)[1]) name += '.' + ext
  return name
}

const VIDEO_HOSTS =
  /(^|\.)(youtube\.com|youtu\.be|bilibili\.com|b23\.tv|douyin\.com|iesdouyin\.com|tiktok\.com|x\.com|twitter\.com|instagram\.com|facebook\.com|fb\.watch|vimeo\.com|dailymotion\.com|weibo\.com|weibo\.cn|xiaohongshu\.com|xhslink\.com|ixigua\.com|twitch\.tv|v\.qq\.com|iqiyi\.com|youku\.com|mgtv\.com|acfun\.cn|ted\.com|soundcloud\.com|nicovideo\.jp|music\.163\.com|reddit\.com)$/i

/** 看起来是视频网站的页面（而不是直接的文件链接） */
export function isVideoPage(url: string): boolean {
  try {
    const u = new URL(url)
    return VIDEO_HOSTS.test(u.hostname) && categoryOf(u.pathname) === 'other' && u.pathname.length > 1
  } catch {
    return false
  }
}

/** HLS、DASH 的播放列表：内容只是一份分段清单，要交给解析组件下载 */
export function isStream(url: string, mime = ''): boolean {
  return /mpegurl|dash\+xml/i.test(mime) || (URL.canParse(url) && /\.(m3u8|mpd)$/i.test(new URL(url).pathname))
}

/** X 会把上传的 GIF 转成没有声音的 MP4 存放，地址和普通视频不同 */
export function isAnimation(url?: string | null): boolean {
  return /^https?:\/\/video\.twimg\.com\/tweet_video\//i.test(url ?? '')
}

/** 一个网页里有多个视频、又没有各自的网址时（例如一条推文里的几张动图），在网址末尾记下是第几个。浏览器打开的仍是原网页 */
const ITEM = /#snowfall-item=(\d+)$/
export const itemUrl = (url: string, n: number): string => `${splitItem(url)[0]}#snowfall-item=${n}`
export function splitItem(url: string): [page: string, item: number | null] {
  const m = ITEM.exec(url)
  return m ? [url.slice(0, m.index), Number(m[1])] : [url, null]
}

/** 百度网盘的分享页。登录后点“下载”得到的文件地址在 baidupcs.com 上，不算在内 */
export function isBaiduShare(url: string): boolean {
  try {
    const u = new URL(url)
    return /^(pan|yun)\.baidu\.com$/i.test(u.hostname) && /^\/(s|share|wap)\//i.test(u.pathname)
  } catch {
    return false
  }
}

/** 从一段文字里取出链接，兼容“复制打开抖音 https://… ”这类分享口令，以及只有一串特征码的情况。 */
export function extractUrls(text: string): string[] {
  const hash = /^\s*([0-9a-f]{40})\s*$/i.exec(text)
  if (hash) return [cleanMagnet(`magnet:?xt=urn:btih:${hash[1]}`)!]
  // 磁力链接里的名称经常直接写中文标点，不能在那里断开
  const found = text.match(/magnet:\?[^\s<>"']+|https?:\/\/[^\s<>"'，。；！？、（）【】《》“”]+/gi) ?? []
  return [...new Set(found.map((u) => cleanMagnet(u) ?? u))]
}

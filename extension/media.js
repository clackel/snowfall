// 从网页的网络请求里认出视频和音频。只看响应头，不读取内容；结果只留在浏览器里，点了下载才交给 Snowfall。
const STREAM_TYPE = /mpegurl|dash\+xml/i
const STREAM_EXT = /\.(m3u8|mpd)$/i
const MEDIA_EXT = /\.(mp4|m4v|webm|mkv|mov|flv|avi|mp3|m4a|aac|flac|ogg|opus|wav)$/i
/** 流媒体切出来的小段，单独下载没有意义 */
const PIECE = /\.(ts|m4s|m4f|cmf[vat]|mp4[av]?frag)$/i
/** 更小的多半是提示音、动图广告或切片 */
const SMALLEST = 512 * 1024
const MOST = 30

const header = (list, name) => list?.find((h) => h.name.toLowerCase() === name)?.value ?? ''

/** 响应是不是值得下载的媒体；不是就返回 null */
export function classify({ url, statusCode, responseHeaders }) {
  if (statusCode !== 200 && statusCode !== 206) return null
  if (!/^https?:/.test(url)) return null
  const path = new URL(url).pathname
  const type = header(responseHeaders, 'content-type').split(';')[0].trim()
  if (STREAM_TYPE.test(type) || STREAM_EXT.test(path)) return { url, kind: 'stream', hls: /mpegurl/i.test(type) || /\.m3u8$/i.test(path), size: null }
  if (PIECE.test(path) || /mp2t|iso\.segment/i.test(type)) return null
  const known = /^(video|audio)\//i.exec(type)?.[1].toLowerCase()
  if (!known && !(/octet-stream/i.test(type) && MEDIA_EXT.test(path))) return null
  const total = /\/(\d+)$/.exec(header(responseHeaders, 'content-range'))?.[1] ?? header(responseHeaders, 'content-length')
  const size = Number(total) || null
  if (size && size < SMALLEST) return null
  return { url, kind: known ?? (/\.(mp3|m4a|aac|flac|ogg|opus|wav)$/i.test(path) ? 'audio' : 'video'), size }
}

/** HLS 主播放列表里列出的各个清晰度和音轨。它们会被网页接着请求，不必单独列出来 */
export function variants(text, base) {
  if (!/#EXT-X-STREAM-INF/.test(text)) return []
  const lines = text.split(/\r?\n/).map((l) => l.trim())
  const found = [...lines.filter((l) => l && !l.startsWith('#')), ...[...text.matchAll(/#EXT-X-(?:MEDIA|I-FRAME-STREAM-INF):.*?URI="([^"]+)"/g)].map((m) => m[1])]
  return found.flatMap((u) => (URL.canParse(u, base) ? [new URL(u, base).href] : []))
}

export function add(items, item) {
  const old = items.find((x) => x.url === item.url)
  if (old) return items.map((x) => (x === old ? { ...x, ...item, parts: item.parts ?? x.parts } : x))
  return [...items, item].slice(-MOST)
}

/** 要显示的：去掉主播放列表里已经包含的，和流媒体放在同一目录下的切片 */
export function visible(items) {
  const parts = new Set(items.flatMap((x) => x.parts ?? []))
  const folder = (url) => url.split(/[?#]/)[0].replace(/[^/]*$/, '')
  const folders = [...items.flatMap((x) => (x.kind === 'stream' ? [x.url, ...(x.parts ?? [])] : []))].map(folder)
  return items.filter((x) => !parts.has(x.url) && (x.kind === 'stream' || !folders.some((f) => folder(x.url).startsWith(f))))
}

export function describe(item) {
  let file = new URL(item.url).pathname.split('/').pop() ?? ''
  try {
    file = decodeURIComponent(file)
  } catch {
    // 不是标准编码，按原样显示
  }
  const size = item.size ? (item.size >= 1e9 ? `${(item.size / 2 ** 30).toFixed(1)} GB` : `${Math.max(1, Math.round(item.size / 2 ** 20))} MB`) : ''
  return { file: file || new URL(item.url).hostname, detail: [{ stream: '流媒体视频', video: '视频文件', audio: '音频文件' }[item.kind], size].filter(Boolean).join(' · ') }
}

import { isAnimation } from '@shared/names'
import type { VideoOption } from '@shared/types'
import type { Cookie } from './engine/cookies'
import type { VideoFormat, VideoInfo } from './tools'

const AUDIO: VideoOption[] = [
  { id: 'mp3', label: '仅音频 MP3', note: '', size: null },
  { id: 'm4a', label: '仅音频 M4A', note: '', size: null }
]
/** 网站把动图存成了视频，可以还原成 GIF */
export const ANIMATED: VideoOption[] = [
  { id: 'gif', label: 'GIF 动图', note: '', size: null },
  { id: 'mp4', label: 'MP4 视频', note: '', size: null }
]
const LABEL: Record<number, string> = { 4320: '8K', 2160: '4K', 1440: '2K' }
const STEPS = [4320, 2160, 1440, 1080, 720, 480, 360, 240, 144]

const hasVideo = (f: VideoFormat): boolean => !!f.vcodec && f.vcodec !== 'none'
const hasAudio = (f: VideoFormat): boolean => !!f.acodec && f.acodec !== 'none'
/** 竖屏视频也按短边算清晰度，和网站显示的一致 */
const shortSide = (f: VideoFormat): number => Math.min(f.width || f.height || 0, f.height || 0)
const step = (n: number): number => STEPS.reduce((a, b) => (Math.abs(b - n) < Math.abs(a - n) ? b : a))
const sizeOf = (f: VideoFormat | undefined, duration?: number | null): number =>
  f?.filesize ?? f?.filesize_approx ?? (f?.tbr && duration ? (f.tbr * 1000 * duration) / 8 : 0)

export function videoOptions(info: VideoInfo, codec: 'compat' | 'small'): VideoOption[] {
  if (isAnimated(info)) return ANIMATED
  const formats = (info.formats ?? []).filter((f) => !f.has_drm)
  const audio = formats.filter((f) => hasAudio(f) && !hasVideo(f)).sort((a, b) => (b.tbr ?? 0) - (a.tbr ?? 0))
  const bestAudio = audio.find((f) => f.ext === 'm4a') ?? audio[0]
  const byStep = new Map<number, VideoFormat[]>()
  for (const f of formats) {
    // 有的网站不标编码，只给一个带分辨率的 mp4
    if (!hasVideo(f) && !(f.vcodec == null && f.height)) continue
    const s = shortSide(f)
    if (!s) continue
    const k = step(s)
    byStep.set(k, [...(byStep.get(k) ?? []), f])
  }
  const options: VideoOption[] = [...byStep.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([height, list]) => {
      const h264 = list.filter((f) => /^(avc|h264)/.test(f.vcodec ?? ''))
      const pool = codec === 'compat' && h264.length ? h264 : list
      const pick = [...pool].sort((a, b) =>
        codec === 'small' ? sizeOf(a, info.duration) - sizeOf(b, info.duration) : (b.tbr ?? 0) - (a.tbr ?? 0)
      )[0]
      const fps = Math.max(...list.map((f) => f.fps ?? 0))
      const note = [fps > 31 ? `${Math.round(fps)} 帧` : '', list.some((f) => /HDR|DV/.test(f.dynamic_range ?? '')) ? '含 HDR' : '']
      const size = sizeOf(pick, info.duration) + (hasAudio(pick) ? 0 : sizeOf(bestAudio, info.duration))
      return { id: String(height), label: LABEL[height] ?? `${height}P`, note: note.filter(Boolean).join(' · '), size: size || null }
    })
  if (!options.length) options.push({ id: 'best', label: '最高画质', note: '', size: null })
  const audioSize = sizeOf(bestAudio, info.duration) || null
  return [...options, ...AUDIO.map((o) => ({ ...o, size: o.id === 'm4a' ? audioSize : null }))]
}

export const PLAYLIST_OPTIONS: VideoOption[] = [
  { id: 'best', label: '最高画质', note: '', size: null },
  { id: '1080', label: '1080P', note: '或最接近的画质', size: null },
  { id: '720', label: '720P', note: '或最接近的画质', size: null },
  { id: '480', label: '480P', note: '或最接近的画质', size: null },
  ...AUDIO
]

export const isAudioQuality = (q: string | null): boolean => q === 'mp3' || q === 'm4a'
const isAnimated = (info: VideoInfo): boolean => [info, ...(info.formats ?? [])].some((f) => isAnimation(f.url))
/** 动图默认存为 GIF。批量添加时没有逐个选择，也按这个来 */
export const wantsGif = (q: string | null, info: VideoInfo): boolean => q === 'gif' || (isAnimated(info) && q !== 'mp4' && !isAudioQuality(q))

/** 清晰度 → yt-dlp 的选择参数 */
export function selectArgs(quality: string | null, codec: 'compat' | 'small', formatId?: string): string[] {
  if (formatId) return ['-f', formatId]
  if (isAudioQuality(quality)) return ['-f', 'ba/b', '-S', 'acodec:m4a']
  const res = /^\d+$/.test(quality ?? '') ? `res:${quality}` : 'res'
  // 分辨率档位是取整过的（比如 1072 也算 1080P），所以用 -S 找最接近的，而不是硬性过滤
  const sort = codec === 'compat' ? [res, 'fps', 'vcodec:h264', 'acodec:m4a'] : [res, 'fps', 'vcodec', 'size', 'acodec:m4a']
  return ['-f', 'bv*+ba/b', '-S', sort.join(',')]
}

/** 普通直链可以交给自己的多线程引擎；HLS/DASH 这类切片流交给 yt-dlp。 */
export function isDirect(f: VideoFormat): boolean {
  return !!f.url && /^https?$/.test(f.protocol ?? '') && !f.fragments?.length
}

const ATTRS = new Set(['domain', 'path', 'expires', 'secure', 'httponly', 'max-age', 'samesite', 'version', 'comment'])

/** yt-dlp 给出的 “a=1; Domain=.x.com; Path=/; b=2; Domain=…” */
export function parseFormatCookies(s: string | null | undefined, url: string): Cookie[] {
  const jar: Cookie[] = []
  if (!s) return jar
  const host = new URL(url).hostname
  for (const part of s.split(/;\s*/)) {
    const eq = part.indexOf('=')
    const key = (eq < 0 ? part : part.slice(0, eq)).trim()
    const value = eq < 0 ? '' : part.slice(eq + 1).trim().replace(/^"(.*)"$/, '$1')
    const last = jar.at(-1)
    if (last && ATTRS.has(key.toLowerCase())) {
      const k = key.toLowerCase()
      if (k === 'domain' && value) Object.assign(last, { domain: value, hostOnly: !value.startsWith('.') })
      else if (k === 'path' && value) last.path = value
      else if (k === 'secure') last.secure = true
    } else if (key && eq > 0) jar.push({ name: key, value, domain: host, path: '/', hostOnly: true })
  }
  return jar
}

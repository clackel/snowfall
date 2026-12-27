import type { Subtitle } from '@shared/types'
import type { VideoInfo } from './tools'

/** 弹幕、聊天记录也被解析组件算作字幕，但不能当字幕用 */
const NOT_SUBTITLES = /^(danmaku|live_chat|rechat|comments)$/
const names = new Intl.DisplayNames('zh-CN', { type: 'language' })
/** 播放器识别的三位语言代码 */
const ISO: Record<string, string> = {
  zh: 'chi', yue: 'chi', cmn: 'chi', en: 'eng', ja: 'jpn', ko: 'kor', fr: 'fre', de: 'ger', es: 'spa', ru: 'rus', pt: 'por', it: 'ita', ar: 'ara', th: 'tha', vi: 'vie', id: 'ind', tr: 'tur'
}
const plain = (code: string): string => code.replace(/^ai-/, '').replace(/-orig$/, '').replace(/_/g, '-')
const base = (code: string): string => plain(code).split('-')[0].toLowerCase()
export const iso = (code: string): string => ISO[base(code)] ?? 'und'

export function languageName(code: string, given?: string): string {
  // 有的网站会在语言后面加上自己的编号，只取语言、文字和地区
  const known = /^[a-z]{2,3}(-[a-z]{4})?(-([a-z]{2}|\d{3}))?(?=-|$)/i.exec(plain(code))?.[0]
  const name = known && names.of(known)
  return name && name.toLowerCase() !== known.toLowerCase() ? name : given || code
}

const order = (code: string): number => {
  const i = ['zh', 'en', 'ja', 'ko'].indexOf(ISO[base(code)] === 'chi' ? 'zh' : base(code))
  return i < 0 ? 9 : i
}

/** 可以下载的字幕，中文和英文在前。自动翻译往往有上百种，只留原文、中文和英文 */
export function listSubtitles(info: VideoInfo): Subtitle[] {
  const pick = (all: VideoInfo['subtitles'], auto: boolean): (Subtitle & { given?: string })[] =>
    Object.entries(all ?? {}).flatMap(([id, files]) =>
      files?.length && /^[\w-]+$/.test(id) && !NOT_SUBTITLES.test(id) ? [{ id, label: languageName(id, files[0].name), auto: auto || id.startsWith('ai-'), given: files[0].name }] : []
    )
  const manual = pick(info.subtitles, false)
  const have = new Set(manual.map((s) => s.id))
  const auto = pick(info.automatic_captions, true).filter((s) => !have.has(s.id))
  const original = new Set(auto.filter((s) => s.id.endsWith('-orig')).map((s) => plain(s.id)))
  const useful = auto.filter((s) => !original.has(s.id) && (s.id.endsWith('-orig') || order(s.id) < 2))
  const list = [...manual, ...(useful.length ? useful : auto.slice(0, 5))].sort((a, b) => Number(a.auto) - Number(b.auto) || order(a.id) - order(b.id))
  const same = (s: Subtitle): boolean => list.filter((x) => x.label === s.label && x.auto === s.auto).length > 1
  return list.map((s) => ({ id: s.id, label: same(s) ? `${s.label}（${s.given ?? s.id}）` : s.label, auto: s.auto }))
}

import { afterEach, describe, expect, it, vi } from 'vitest'
import { Finisher } from '../src/main/finish'
import { power, preparePower } from '../src/main/power'
import { listSubtitles } from '../src/main/subtitles'
import type { VideoInfo } from '../src/main/tools'
import { parseHash } from '../src/shared/hash'
import { isStream } from '../src/shared/names'
import { clock, limitNow, nextTime, parseClock } from '../src/shared/time'

const at = (h: number, m = 0): Date => new Date(2026, 11, 31, h, m)

describe('时间', () => {
  it('识别各种写法，拒绝无效的', () => {
    expect(['23:05', '2305', '7:30', '730', '23：05', ' 0:00 '].map(parseClock)).toEqual([1385, 1385, 450, 450, 1385, 0])
    expect(['24:00', '12:60', '', '5', 'ab:cd'].map(parseClock)).toEqual([null, null, null, null, null])
    expect(clock(65)).toBe('01:05')
  })
  it('今天还没到就是今天，过了就是明天，跨年也对', () => {
    expect(new Date(nextTime(23 * 60, at(22)))).toEqual(at(23))
    expect(new Date(nextTime(23 * 60, at(23)))).toEqual(new Date(2027, 0, 1, 23))
    expect(new Date(nextTime(60, at(22)))).toEqual(new Date(2027, 0, 1, 1))
  })
  it('分时段限速，时段可以跨过零点', () => {
    const s = { speedLimit: 100, limitWhen: 'period' as const, limitFrom: 480, limitTo: 1380 }
    expect([7, 8, 22, 23].map((h) => limitNow(s, at(h)))).toEqual([0, 100, 100, 0])
    const night = { ...s, limitFrom: 1380, limitTo: 480 }
    expect([7, 8, 22, 23].map((h) => limitNow(night, at(h)))).toEqual([100, 0, 0, 100])
    expect(limitNow({ ...s, limitTo: 480 }, at(3))).toBe(100)
    expect(limitNow({ ...s, limitWhen: 'always' }, at(3))).toBe(100)
  })
})

describe('校验值', () => {
  const sha = 'E3B0C44298FC1C149AFBF4C8996FB92427AE41E4649B934CA495991B7852B855'
  it('按长度认出算法，整行粘贴也可以', () => {
    expect(parseHash(sha)).toEqual({ algorithm: 'sha256', label: 'SHA-256', value: sha.toLowerCase() })
    for (const line of [`${sha}  setup.exe`, `SHA256 (a.zip) = ${sha}`, `sha256:${sha}`, `  ${sha}\n`]) expect(parseHash(line)?.value).toBe(sha.toLowerCase())
    expect(parseHash('d41d8cd98f00b204e9800998ecf8427e')?.label).toBe('MD5')
    expect(parseHash('da39a3ee5e6b4b0d3255bfef95601890afd80709')?.label).toBe('SHA-1')
  })
  it('不完整、不是十六进制，或有好几个时不猜', () => {
    for (const bad of ['', 'abc', sha.slice(1), sha + '0', sha.replace('E', 'G'), `${sha} ${sha}`]) expect(parseHash(bad)).toBe(null)
  })
})

describe('字幕列表', () => {
  const file = [{ ext: 'vtt' }]
  it('中文、英文在前，弹幕不算字幕，自动翻译只留有用的', () => {
    const list = listSubtitles({
      subtitles: { fr: file, 'zh-Hans': file, danmaku: [{ ext: 'xml' }], en: file, '../x': file },
      automatic_captions: { 'ja-orig': file, ja: file, 'zh-Hant': file, en: file, sw: file, de: file }
    } as unknown as VideoInfo)
    expect(list.map((s) => [s.id, s.label, s.auto])).toEqual([
      ['zh-Hans', '简体中文', false], ['en', '英语', false], ['fr', '法语', false], ['zh-Hant', '繁体中文', true], ['ja-orig', '日语', true]
    ])
  })
  it('同一种语言有好几份时能分得清；没有字幕返回空', () => {
    const list = listSubtitles({ subtitles: { 'en-abc12': [{ name: 'English - Commentary' }], en: [{ name: 'English' }] } } as unknown as VideoInfo)
    expect(list.map((s) => s.label)).toEqual(['英语（English - Commentary）', '英语（English）'])
    expect(listSubtitles({} as VideoInfo)).toEqual([])
  })
})

it('认出流媒体的播放列表', () => {
  expect(isStream('https://a.com/v/master.m3u8?token=1')).toBe(true)
  expect(isStream('https://a.com/play', 'application/vnd.apple.mpegurl')).toBe(true)
  expect(isStream('https://a.com/v.mp4?x=.m3u8', 'video/mp4')).toBe(false)
})

describe('全部完成后', () => {
  afterEach(() => void vi.useRealTimers())
  const make = (): { f: Finisher; log: string[]; close: () => void } => {
    vi.useFakeTimers()
    const log: string[] = []
    let onClosed = (): void => {}
    const f = new Finisher({
      show: (x, closed) => {
        log.push(`显示 ${x.action} 失败 ${x.failed}`)
        onClosed = closed
        return () => { log.push('收起'); closed() }
      },
      run: (a) => log.push(`执行 ${a}`), changed: () => {}
    })
    return { f, log, close: () => onClosed() }
  }
  it('倒计时结束后执行一次，之后恢复为不操作', () => {
    const { f, log } = make()
    f.set('shutdown')
    f.failure()
    f.idle()
    vi.advanceTimersByTime(59_000)
    expect(log).toEqual(['显示 shutdown 失败 1'])
    vi.advanceTimersByTime(2000)
    expect(log.at(-1)).toBe('执行 shutdown')
    f.idle()
    vi.advanceTimersByTime(200_000)
    expect(log.filter((l) => l.startsWith('执行'))).toHaveLength(1)
    expect(f.action).toBe('none')
  })
  it('没有设置时什么都不做；关掉窗口就取消', () => {
    const { f, log, close } = make()
    f.idle()
    expect(log).toEqual([])
    f.set('sleep')
    f.idle()
    close()
    vi.advanceTimersByTime(200_000)
    expect(log).toEqual(['显示 sleep 失败 0', '收起'])
    expect(f.action).toBe('none')
  })
  it('倒计时期间来了新任务：先收起，等新任务也完成再倒计时', () => {
    const { f, log } = make()
    f.set('sleep')
    f.idle()
    f.interrupt()
    vi.advanceTimersByTime(200_000)
    expect(f.action).toBe('sleep')
    f.idle()
    f.now()
    expect(log).toEqual(['显示 sleep 失败 0', '收起', '显示 sleep 失败 0', '收起', '执行 sleep'])
  })
  it('两个系统各用各的命令；Mac 关机要先获得允许', async () => {
    const ran: string[] = []
    const exec = async (file: string, args: string[]): Promise<void> => void ran.push([file.split(/[\\/]/).pop(), ...args].join(' '))
    await power('sleep', 'darwin', exec)
    await power('shutdown', 'darwin', exec)
    await power('shutdown', 'win32', exec)
    await power('sleep', 'win32', exec)
    expect(ran.slice(0, 3)).toEqual(['pmset sleepnow', 'osascript -e tell application "System Events" to shut down', 'shutdown.exe /s /t 0'])
    expect(ran[3]).toMatch(/powershell\.exe .*SetSuspendState\('Suspend'/)
    const denied = async (): Promise<void> => { throw new Error('-1743') }
    await expect(preparePower('shutdown', 'darwin', denied)).rejects.toThrow('自动化')
    await preparePower('sleep', 'darwin', denied)
    await preparePower('shutdown', 'win32', denied)
  })
})

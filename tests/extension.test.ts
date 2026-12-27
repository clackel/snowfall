import { describe as group, expect, it } from 'vitest'
// @ts-expect-error 扩展是普通的 JavaScript，没有类型
import { add, classify, describe, variants, visible } from '../extension/media.js'

const MB = 1024 * 1024
const res = (url: string, type: string, size?: number, extra: Record<string, string> = {}, statusCode = 200): unknown => ({
  url, statusCode, responseHeaders: Object.entries({ 'Content-Type': type, ...(size ? { 'Content-Length': String(size) } : {}), ...extra }).map(([name, value]) => ({ name, value }))
})

group('网页里的媒体', () => {
  it('认出视频、音频和流媒体', () => {
    expect(classify(res('https://a.com/x', 'video/mp4', 9 * MB))).toMatchObject({ kind: 'video', size: 9 * MB })
    expect(classify(res('https://a.com/x.mp3', 'audio/mpeg; charset=x', 3 * MB))).toMatchObject({ kind: 'audio' })
    expect(classify(res('https://a.com/v/index.m3u8?t=1', 'text/plain'))).toMatchObject({ kind: 'stream', hls: true })
    expect(classify(res('https://a.com/play', 'application/x-mpegURL'))).toMatchObject({ kind: 'stream', hls: true })
    expect(classify(res('https://a.com/v.mpd', 'application/dash+xml'))).toMatchObject({ kind: 'stream', hls: false })
    expect(classify(res('https://a.com/a.flv', 'application/octet-stream', 5 * MB))).toMatchObject({ kind: 'video' })
  })
  it('分段请求按整个文件的大小算', () => {
    expect(classify(res('https://a.com/x.mp4', 'video/mp4', 1024, { 'Content-Range': `bytes 0-1023/${80 * MB}` }, 206))).toMatchObject({ size: 80 * MB })
  })
  it('切片、提示音、普通文件和出错的响应都不算', () => {
    for (const r of [
      res('https://a.com/1.ts', 'video/mp2t', 9 * MB), res('https://a.com/1.m4s', 'video/mp4', 9 * MB), res('https://a.com/ding.mp3', 'audio/mpeg', 20_000),
      res('https://a.com/a.zip', 'application/octet-stream', 9 * MB), res('https://a.com/api', 'application/json', 9 * MB), res('https://a.com/x.mp4', 'video/mp4', 9 * MB, {}, 403)
    ]) expect(classify(r)).toBe(null)
  })
  it('主播放列表里的清晰度、音轨，以及同一目录下的切片不重复列出', () => {
    const master = 'https://a.com/v/master.m3u8'
    const text = '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",URI="audio/zh.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1\n720p.m3u8\r\n#EXT-X-STREAM-INF:BANDWIDTH=2\nhttps://b.com/1080p.m3u8\n'
    const parts = variants(text, master)
    expect(parts).toEqual(['https://a.com/v/720p.m3u8', 'https://b.com/1080p.m3u8', 'https://a.com/v/audio/zh.m3u8'])
    expect(variants('#EXTM3U\n#EXTINF:4,\n1.ts\n', master)).toEqual([])
    const stream = (url: string): object => ({ url, kind: 'stream', size: null })
    const file = (url: string): object => ({ url, kind: 'video', size: MB })
    const items = [stream(master), ...parts.map(stream), file('https://a.com/v/720p/1.mp4'), file('https://c.com/ad.mp4')].reduce<object[]>((all, x) => add(all, x), [])
    expect(visible(add(items, { ...stream(master), parts })).map((x: { url: string }) => x.url)).toEqual([master, 'https://c.com/ad.mp4'])
  })
  it('同一个地址只记一次，再次请求时不丢掉已知的信息；数量有上限', () => {
    const one = add(add([], { url: 'https://a.com/m.m3u8', kind: 'stream', parts: ['x'] }), { url: 'https://a.com/m.m3u8', kind: 'stream' })
    expect(one).toEqual([{ url: 'https://a.com/m.m3u8', kind: 'stream', parts: ['x'] }])
    let many: object[] = []
    for (let i = 0; i < 50; i++) many = add(many, { url: `https://a.com/${i}.mp4`, kind: 'video' })
    expect(many).toHaveLength(30)
    expect(many.at(-1)).toMatchObject({ url: 'https://a.com/49.mp4' })
  })
  it('名称和大小', () => {
    expect(describe({ url: 'https://a.com/%E9%9B%AA.mp4?x=1', kind: 'video', size: 5 * MB })).toEqual({ file: '雪.mp4', detail: '视频文件 · 5 MB' })
    expect(describe({ url: 'https://a.com/%ZZ.m3u8', kind: 'stream', size: null })).toEqual({ file: '%ZZ.m3u8', detail: '流媒体视频' })
    expect(describe({ url: 'https://a.com/', kind: 'video', size: 2 ** 31 })).toEqual({ file: 'a.com', detail: '视频文件 · 2.0 GB' })
  })
})

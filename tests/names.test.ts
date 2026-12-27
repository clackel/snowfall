import { describe, expect, it } from 'vitest'
import { extractUrls, isBaiduShare, isVideoPage, nameFromDisposition, pickName, safeName } from '../src/shared/names'
import { cookieHeader, storeSetCookie, toNetscape } from '../src/main/engine/cookies'
import { explain } from '../src/main/tools'
import { parseFormatCookies, selectArgs, videoOptions } from '../src/main/video'

const latin1 = (bytes: number[]): string => String.fromCharCode(...bytes)

describe('文件名', () => {
  it('去掉路径穿越和系统不允许的字符', () => {
    expect(safeName('../../etc/passwd')).toBe('_.._etc_passwd')
    expect(safeName('a<b>:"c|?*.zip')).toBe('a_b___c___.zip')
    expect(safeName('CON.txt')).toBe('_CON.txt')
    expect(safeName('报告.pdf. ')).toBe('报告.pdf')
    expect(safeName('photo\u202Egpj.exe')).toBe('photogpj.exe')
    expect(safeName('')).toBe('download')
  })
  it('超长中文名按字节截断并保留扩展名', () => {
    const n = safeName('长'.repeat(300) + '.mp4')
    expect(Buffer.byteLength(n)).toBeLessThanOrEqual(200)
    expect(n.endsWith('.mp4')).toBe(true)
  })
  it('解析 Content-Disposition 的各种写法', () => {
    expect(nameFromDisposition(`attachment; filename="x.zip"; filename*=UTF-8''%E6%8A%A5%E5%91%8A.zip`)).toBe('报告.zip')
    expect(nameFromDisposition('attachment; filename=plain.bin')).toBe('plain.bin')
    expect(nameFromDisposition('attachment; filename="a;b.txt"')).toBe('a;b.txt')
    expect(nameFromDisposition(`attachment; filename="${latin1([...Buffer.from('报告.zip')])}"`)).toBe('报告.zip')
    expect(nameFromDisposition(`attachment; filename="${latin1([0xb1, 0xa8, 0xb8, 0xe6])}.zip"`)).toBe('报告.zip') // GBK
    expect(nameFromDisposition('inline')).toBeNull()
  })
  it('从网址和类型推断', () => {
    expect(pickName('https://a.com/%E6%96%87%E4%BB%B6.pdf?x=1')).toBe('文件.pdf')
    expect(pickName('https://a.com/download', undefined, 'application/zip')).toBe('download.zip')
    expect(pickName('https://a.com/')).toBe('download')
  })
})

describe('链接识别', () => {
  it('从分享文案里取出链接', () => {
    expect(extractUrls('8.99 复制打开抖音，看看【某人】 https://v.douyin.com/abc123/ 快来看')).toEqual(['https://v.douyin.com/abc123/'])
    expect(extractUrls('http://a.com/1\nhttp://a.com/2\nhttp://a.com/1')).toEqual(['http://a.com/1', 'http://a.com/2'])
  })
  it('区分视频页面和普通文件', () => {
    expect(isVideoPage('https://www.bilibili.com/video/BV1GJ411x7h7')).toBe(true)
    expect(isVideoPage('https://youtu.be/abc')).toBe(true)
    expect(isVideoPage('https://notyoutube.com/watch')).toBe(false)
    expect(isVideoPage('https://x.com/a/b.zip')).toBe(false)
  })
  it('认出百度网盘的分享页，不影响网盘给出的文件地址', () => {
    for (const url of ['https://pan.baidu.com/s/1abc?pwd=1234', 'https://pan.baidu.com/share/init?surl=abc', 'http://yun.baidu.com/s/1abc', 'https://pan.baidu.com/wap/init?surl=abc']) expect(isBaiduShare(url)).toBe(true)
    for (const url of ['https://whzj-cu01.baidupcs.com/file/abc?fn=a.gz', 'https://d.pcs.baidu.com/file/abc', 'https://pan.baidu.com/disk/main', 'https://notpan.baidu.com.example.com/s/1', 'https://a.com/s/1']) expect(isBaiduShare(url)).toBe(false)
  })
})

describe('Cookie', () => {
  const jar = [
    { name: 'a', value: '1', domain: '.site.com', path: '/', secure: true },
    { name: 'b', value: '2', domain: 'site.com', path: '/dl', hostOnly: true }
  ]
  it('只发给有权看到的网址', () => {
    expect(cookieHeader(jar, new URL('https://site.com/dl/x'))).toBe('a=1; b=2')
    expect(cookieHeader(jar, new URL('https://cdn.site.com/dl/x'))).toBe('a=1')
    expect(cookieHeader(jar, new URL('http://site.com/dlx'))).toBeUndefined()
    expect(cookieHeader(jar, new URL('https://evil-site.com/'))).toBeUndefined()
  })
  it('网站不能给别的域名种 Cookie', () => {
    const j: typeof jar = []
    storeSetCookie(j, ['x=1; Domain=other.com'], new URL('https://site.com/'))
    expect(j[0].domain).toBe('site.com')
  })
  it('导出给 yt-dlp', () => {
    expect(toNetscape(jar)).toContain('.site.com\tTRUE\t/\tTRUE\t0\ta\t1')
    expect(toNetscape([{ name: 'n', value: 'a\nb', domain: 'x.com', path: '/' }]).split('\n').length).toBe(3)
  })
  it('解析 yt-dlp 给出的 Cookie', () => {
    const c = parseFormatCookies('tt=abc=; Domain=.tiktok.com; Path=/; Secure; Expires=123; sid=9; Domain=.tiktok.com', 'https://v16.tiktok.com/x')
    expect(cookieHeader(c, new URL('https://v16.tiktok.com/x'))).toBe('tt=abc=; sid=9')
  })
})

describe('视频', () => {
  it('竖屏视频按短边显示清晰度，并估算大小', () => {
    const o = videoOptions({
      id: '1', title: 't', format_id: '', ext: 'mp4', duration: 10,
      formats: [
        { format_id: 'v', ext: 'mp4', width: 1080, height: 1920, vcodec: 'avc1', acodec: 'none', filesize: 1000, tbr: 5 },
        { format_id: 'v2', ext: 'mp4', width: 1080, height: 1920, vcodec: 'av01', acodec: 'none', filesize: 400, tbr: 2 },
        { format_id: 'a', ext: 'm4a', vcodec: 'none', acodec: 'mp4a', filesize: 100, tbr: 1 }
      ]
    }, 'compat')
    expect(o.map((x) => x.id)).toEqual(['1080', 'mp3', 'm4a'])
    expect(o[0].size).toBe(1100)
  })
  it('选择参数', () => {
    expect(selectArgs('720', 'compat')).toEqual(['-f', 'bv*+ba/b', '-S', 'res:720,fps,vcodec:h264,acodec:m4a'])
    expect(selectArgs('best', 'compat', '30080+30280')).toEqual(['-f', '30080+30280'])
  })
  it('报错翻译成可操作的提示', () => {
    expect(explain("ERROR: [youtube] x: Sign in to confirm you're not a bot.")).toContain('扩展')
    expect(explain('ERROR: Unsupported URL: https://a.com')).toContain('未在该页面找到')
    expect(explain('ERROR: [x] This video is DRM protected')).toContain('DRM')
  })
})

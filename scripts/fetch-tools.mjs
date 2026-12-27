// 下载视频功能需要的两个开源组件：yt-dlp（解析视频网站）和 ffmpeg（合并音视频）。
// 只从官方 GitHub Release 下载，并校验 SHA-256；校验不过会直接报错，不会留下文件。
//   node scripts/fetch-tools.mjs                                   当前系统
//   node scripts/fetch-tools.mjs --platform=win32 --arch=x64       指定目标
//   node scripts/fetch-tools.mjs --platform=darwin --arch=arm64,x64
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, '').split('=')))
const platform = args.platform ?? process.platform
const arches = (args.arch ?? process.arch).split(',')
const force = 'force' in args

const YTDLP = '2026.12.12'
const FFMPEG = 'b6.1.1'
// 用目录版（zip）而不是单文件版：单文件版每次启动都要重新解压，macOS 上会慢十几秒
const ytdlpAsset = { darwin: 'yt-dlp_macos.zip', win32: 'yt-dlp_win.zip' }
const ytdlpBin = { darwin: 'yt-dlp_macos', win32: 'yt-dlp.exe' }
// ffmpeg 发布页给出的 SHA-256（.gz 文件）
const ffmpegSha = {
  'darwin-arm64': '8923876afa8db5585022d7860ec7e589af192f441c56793971276d450ed3bbfa',
  'darwin-x64': '929b375c1182d956c51f7ac25e0b2b0411fb01f6f407aa15c9758efeb4242106',
  'win32-x64': '8883a3dffbd0a16cf4ef95206ea05283f78908dbfb118f73c83f4951dcc06d77'
}

// 用系统自带的 curl：它认 HTTP(S)_PROXY，macOS 和 Windows 10+ 都有。
async function download(url, dest) {
  await run('curl', ['-fsSL', '--retry', '3', '--connect-timeout', '20', '-o', dest, url])
  return readFile(dest)
}
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

async function verified(name, url, expected, tmp) {
  console.log(`下载 ${name} …`)
  const raw = await download(url, tmp)
  const actual = sha256(raw)
  if (actual !== expected) throw new Error(`${name} 校验失败：期望 ${expected}，实际 ${actual}`)
  return raw
}

if (!ytdlpAsset[platform]) throw new Error(`不支持的平台：${platform}`)
await Promise.all(
  arches.map(async (arch) => {
    const key = `${platform}-${arch}`
    if (!ffmpegSha[key]) throw new Error(`不支持的目标：${key}`)
    const dir = join(root, 'resources', 'bin', key)
    await mkdir(dir, { recursive: true })
    const ext = platform === 'win32' ? '.exe' : ''
    const stampFile = join(dir, 'versions.json')
    const stamp = JSON.stringify({ ytdlp: YTDLP, ffmpeg: FFMPEG })
    const ytdlpDir = join(dir, 'yt-dlp')
    const ytdlp = join(ytdlpDir, ytdlpBin[platform])
    const ffmpeg = join(dir, 'ffmpeg' + ext)
    const current = await readFile(stampFile, 'utf8').catch(() => '')
    if (!force && current === stamp && existsSync(ytdlp) && existsSync(ffmpeg)) {
      console.log(`${key}：组件已就绪`)
      return
    }
    const base = `https://github.com/yt-dlp/yt-dlp/releases/download/${YTDLP}`
    const sums = (await download(`${base}/SHA2-256SUMS`, join(dir, 'sums.download'))).toString()
    await rm(join(dir, 'sums.download'), { force: true })
    const expected = sums.split('\n').map((l) => l.trim().split(/\s+/)).find((p) => p[1] === ytdlpAsset[platform])?.[0]
    if (!expected) throw new Error('yt-dlp 校验清单里没有对应文件')
    const zip = join(dir, 'yt-dlp.download')
    const gz = join(dir, 'ffmpeg.download')
    try {
      await Promise.all([
        (async () => {
          await verified(`${key} yt-dlp ${YTDLP}`, `${base}/${ytdlpAsset[platform]}`, expected, zip)
          await rm(ytdlpDir, { recursive: true, force: true })
          await mkdir(ytdlpDir, { recursive: true })
          // macOS 和 Windows 10+ 自带的 tar 都能解 zip；Windows 上写全路径，避开 Git 附带的 GNU tar
          const tar = process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar'
          await run(tar, ['-xf', zip, '-C', ytdlpDir])
          await chmod(ytdlp, 0o755)
        })(),
        (async () => {
          const url = `https://github.com/eugeneware/ffmpeg-static/releases/download/${FFMPEG}/ffmpeg-${key}.gz`
          const raw = await verified(`${key} ffmpeg ${FFMPEG}`, url, ffmpegSha[key], gz)
          await writeFile(ffmpeg, gunzipSync(raw), { mode: 0o755 })
        })()
      ])
    } finally {
      await Promise.all([rm(zip, { force: true }), rm(gz, { force: true })])
    }
    await writeFile(stampFile, stamp)
    console.log(`${key}：完成`)
  })
)

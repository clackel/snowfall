// 打包后检查：视频组件必须存在，是目标系统的可执行文件，并且允许随安装包分发
const { readFileSync, existsSync } = require('node:fs')
const { join } = require('node:path')

exports.default = async ({ appOutDir, electronPlatformName: platform, packager }) => {
  const win = platform === 'win32'
  const resources = win ? join(appOutDir, 'resources') : join(appOutDir, `${packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
  const files = win ? ['bin/ffmpeg.exe', 'bin/yt-dlp/yt-dlp.exe'] : ['bin/ffmpeg', 'bin/yt-dlp/yt-dlp_macos']
  for (const f of [...files, 'extension/manifest.json', 'licenses/GPL-3.0.txt', 'licenses/THIRD_PARTY_NOTICES.md']) {
    const path = join(resources, f)
    if (!existsSync(path)) throw new Error(`安装包缺少 ${f}，请先运行 scripts/fetch-tools.mjs 下载对应平台的组件`)
    if (!f.startsWith('bin/')) continue
    const data = readFileSync(path)
    if ((data.subarray(0, 2).toString() === 'MZ') !== win) throw new Error(`${f} 不是 ${platform} 的可执行文件`)
    if (data.includes('not legally redistributable')) throw new Error(`${f} 的许可证不允许分发，请更换为其他构建`)
  }
}

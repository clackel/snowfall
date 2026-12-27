// 在 Mac 上测试、打包三个平台的安装包，并发布到 GitHub
//   npm run release                 测试、打包、检查，安装包放在 release/，不联网发布
//   npm run release -- --publish    上传上一步的安装包并创建发布页。中断后可重新运行，已上传的文件不会重复上传
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

process.chdir(fileURLToPath(new URL('..', import.meta.url)))
const read = (cmd, ...args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const stop = (message) => {
  console.error(message)
  process.exit(1)
}
const run = (cmd, ...args) => {
  try {
    execFileSync(cmd, args, { stdio: 'inherit' })
  } catch {
    stop(`未完成：${[cmd, ...args].join(' ')}`)
  }
}

const { version } = JSON.parse(readFileSync('package.json', 'utf8'))
const tag = `v${version}`
const files = ['win-x64.exe', 'mac-arm64.dmg', 'mac-x64.dmg'].map((x) => `Snowfall-${version}-${x}`)
// 记录安装包由哪次提交打包，避免发布的安装包与标签处的源码不一致
const stamp = 'release/commit.txt'

if (process.platform !== 'darwin') stop('需要在 Mac 上运行，才能同时打包 macOS 版和 Windows 版。')
if (JSON.parse(readFileSync('extension/manifest.json', 'utf8')).version !== version) stop('package.json 与 extension/manifest.json 中的版本号不一致。')
const changes = readFileSync('CHANGELOG.md', 'utf8').split(/^## /m).find((x) => x.split('\n')[0].trim() === version)?.split('\n').slice(1).join('\n').trim()
if (!changes) stop(`CHANGELOG.md 中没有 ${version} 的内容。`)
if (read('git', 'status', '--porcelain')) stop('有尚未提交的改动，请先提交。')
const commit = read('git', 'rev-parse', 'HEAD')

if (process.argv.includes('--publish')) publish()
else build()

function build() {
  rmSync(stamp, { force: true })
  run('npm', 'test')
  run('npm', 'run', 'build')
  run('node', 'scripts/fetch-tools.mjs', '--platform=darwin', '--arch=arm64,x64')
  run('node', 'scripts/fetch-tools.mjs', '--platform=win32', '--arch=x64')
  run('npx', 'electron-builder', '--mac', '--win', '--publish', 'never')

  for (const f of files) if (!existsSync(join('release', f))) stop(`缺少安装包：${f}`)
  for (const f of files.filter((x) => x.endsWith('.dmg'))) run('hdiutil', 'verify', '-quiet', join('release', f))
  for (const dir of ['mac-arm64', 'mac']) run('codesign', '--verify', '--strict', `release/${dir}/Snowfall.app`)
  // Apple 芯片的 Mac 可以通过 Rosetta 运行 Intel 版，两个版本都实际启动一次
  for (const dir of process.arch === 'arm64' ? ['mac-arm64', 'mac'] : ['mac']) run('node', 'scripts/smoke.mjs', `release/${dir}/Snowfall.app/Contents/MacOS/Snowfall`)

  // 只留下安装包，避免系统把 release/ 中的程序当作已安装的 Snowfall 打开
  for (const x of ['mac-arm64', 'mac', 'win-unpacked', 'builder-debug.yml', ...files.map((f) => f + '.blockmap')]) rmSync(join('release', x), { recursive: true, force: true })
  writeFileSync(stamp, commit + '\n')
  console.log(`\n${tag} 的安装包已打包并通过检查。推送标签后，运行 npm run release -- --publish 发布。`)
}

function publish() {
  if (!existsSync(stamp) || readFileSync(stamp, 'utf8').trim() !== commit) stop('安装包不是由当前提交打包的，请先运行 npm run release。')
  // 附注标签另有自己的编号，^{} 一行才是它指向的提交
  const remote = read('git', 'ls-remote', 'origin', `refs/tags/${tag}`, `refs/tags/${tag}^{}`).split('\n').at(-1).split('\t')[0]
  if (remote !== commit) stop(remote ? `GitHub 上的标签 ${tag} 不是当前提交。` : `请先推送标签 ${tag}。`)

  const release = () => JSON.parse(read('gh', 'release', 'view', tag, '--json', 'isDraft,assets'))
  const uploaded = (f) => release().assets.some((a) => a.name === f && a.digest === `sha256:${createHash('sha256').update(readFileSync(join('release', f))).digest('hex')}`)
  let current = null
  try {
    current = release()
  } catch (e) {
    if (!/release not found/.test(e.stderr)) throw e
  }
  if (current && !current.isDraft) stop(`${tag} 已经发布。`)
  if (!current) {
    const notes = `${changes}\n\n${readFileSync('scripts/release-notes.md', 'utf8').trim()}\n`
    execFileSync('gh', ['release', 'create', tag, '--draft', '--verify-tag', '--title', `Snowfall ${version}`, '--notes-file', '-'], { input: notes, stdio: ['pipe', 'inherit', 'inherit'] })
  }
  // 三个安装包都上传并核对后才公开，检查更新的用户不会看到不完整的发布页
  for (const f of files) {
    if (uploaded(f)) continue
    console.log(`上传 ${f} …`)
    run('gh', 'release', 'upload', tag, join('release', f), '--clobber')
    if (!uploaded(f)) stop(`${f} 上传后校验不一致，请重新运行。`)
  }
  run('gh', 'release', 'edit', tag, '--draft=false', '--latest')
  console.log(`${tag} 已发布。`)
}

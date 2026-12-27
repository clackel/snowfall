// 汇总打包进程序里的 npm 组件的许可证，写入 licenses/npm-packages.txt。依赖有变动时重新运行：npm run licenses
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (dir) => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
/** 实际会被打包的入口，其余都是只在开发时使用的工具 */
const ENTRY = [...Object.keys(read(root).dependencies), 'react', 'react-dom', 'lucide-react', 'webtorrent']

/** 按 Node 的查找顺序，从使用它的组件所在位置逐级往上找 */
function locate(name, from) {
  for (let dir = from; ; dir = dirname(dir)) {
    const path = join(dir, 'node_modules', name)
    if (existsSync(join(path, 'package.json'))) return path
    if (dir === root) return null
  }
}
const found = new Map()
function visit(name, from) {
  const dir = locate(name, from)
  if (!dir || found.has(dir)) return
  const pkg = read(dir)
  found.set(dir, pkg)
  for (const dep of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) visit(dep, dir)
}
for (const name of ENTRY) visit(name, root)

const texts = new Map()
for (const [dir, pkg] of found) {
  const file = readdirSync(dir).find((f) => /^(licen[cs]e|copying)(\.|$)/i.test(f))
  const license = typeof pkg.license === 'string' ? pkg.license : (pkg.license?.type ?? pkg.licenses?.[0]?.type)
  if (!license && !file) throw new Error(`没有找到许可证：${relative(root, dir)}`)
  const author = typeof pkg.author === 'string' ? pkg.author.replace(/\s*[<(].*$/, '') : pkg.author?.name
  // 有的组件没有附带许可证全文，写明许可证名称和作者
  const text = file ? readFileSync(join(dir, file), 'utf8').replace(/\r\n/g, '\n').trim() : `${license} License${author ? `\nCopyright (c) ${author}` : ''}`
  texts.set(text, [...(texts.get(text) ?? []), `${pkg.name} ${pkg.version}`])
}
const blocks = [...texts].map(([text, names]) => [[...new Set(names)].sort().join('\n'), text]).sort((a, b) => (a[0] < b[0] ? -1 : 1))
writeFileSync(join(root, 'licenses/npm-packages.txt'), blocks.map(([names, text]) => `${names}\n\n${text}\n`).join(`\n${'-'.repeat(72)}\n\n`))
console.log(`共 ${found.size} 个组件，${blocks.length} 份许可证`)

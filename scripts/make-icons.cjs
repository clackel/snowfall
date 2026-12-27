// 从一份图案生成所有图标（需要在 Mac 上运行）：electron scripts/make-icons.cjs
const { app, BrowserWindow } = require('electron')
const { execFileSync } = require('node:child_process')
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { dirname, join } = require('node:path')
const root = join(__dirname, '..')

// 雪落成箭头：雪点越往下越大越亮，最后汇成向下的箭头。画布 112×112
const SKY = '#1f6fe0'
const TONES = { far: '#93baf0', mid: '#bcd4f6', near: '#eff5fd', arrow: '#ffffff' }
const FALLING = [[56, 58, 8.4, 'near'], [56, 38.5, 6.5, 'mid'], [56, 22, 4.9, 'mid']]
const DRIFTING = [[35, 46, 4.2, 'far'], [77, 41, 3.9, 'far'], [39, 27, 3.5, 'far'], [72, 21, 3.1, 'far']]
const SIMPLE = [[56, 58, 9.6, 'near'], [56, 36, 7.4, 'mid']]

const dots = (list, k, ink) => list.map(([x, y, r, tone]) => `<circle cx="${x}" cy="${y}" r="${r * k}" fill="${ink ?? TONES[tone]}"/>`).join('')
const arrow = (width, ink) => `<path d="M29 65L56 91L83 65" fill="none" stroke="${ink ?? TONES.arrow}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"/>`
// shown 是图标在屏幕上显示的边长：太小时省掉两侧的雪，只留主干和箭头
const art = (shown, ink) => shown <= 24
  ? `<g transform="translate(0 -6)">${dots(SIMPLE, 1, ink)}${arrow(17, ink)}</g>`
  : `<g transform="translate(0 -2)">${dots([...FALLING, ...DRIFTING], shown <= 40 ? 1.08 : 1, ink)}${arrow(15, ink)}</g>`
const svg = (body) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 112 112" width="1024" height="1024">${body}</svg>`

const full = (shown) => svg(`<rect width="112" height="112" rx="26" fill="${SKY}"/>${art(shown)}`)
// Mac 图标按苹果的模板在四周留边：1024 里占 824，圆角 185
const mac = (shown) => svg(`<g transform="translate(10.9375 10.9375) scale(${824 / 1024})"><rect width="112" height="112" rx="25.2" fill="${SKY}"/>${art(shown)}</g>`)
// 菜单栏模板图只有黑色和透明，没有底板，图案放大到撑满
const template = svg(`<g transform="translate(56 56) scale(1.3) translate(-56 -58)">${art(18, '#000')}</g>`)

// Mac 安装窗口的背景。应用图标在上，“应用程序”文件夹在下，雪从图标落向文件夹。图标的位置写在 electron-builder.yml 的 dmg 里，要和这里一致。
// 图标本身也是晴蓝，所以垫一块白底；名称由访达写在白底下方，深浅两种外观下的黑字和白字在这个蓝色上都看得清
// 窗口和背景一样大，但高度里包括约 30 的标题栏，所以底部要多留一些
const DMG = [480, 600]
const plate = (y) => `<rect x="188" y="${y - 52}" width="104" height="104" rx="26" fill="#fff"/>`
const dmg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${DMG.join(' ')}" width="${DMG[0] * 2}" height="${DMG[1] * 2}"><rect width="100%" height="100%" fill="${SKY}"/>
  ${plate(124)}${plate(412)}<g transform="translate(240 279) scale(1.25) translate(-56 -56)">${dots([...FALLING, ...DRIFTING], 1)}${arrow(15)}</g>
  <text x="240" y="520" fill="#fff" font-family="PingFang SC" font-size="13" text-anchor="middle">将 Snowfall 拖动到“应用程序”文件夹，即可完成安装</text></svg>`

let win
/** 返回指定大小的 PNG 和 RGBA 像素 */
async function render(source, size, height = size) {
  const { png, pixels } = await win.webContents.executeJavaScript(`(async () => {
    const img = new Image(); img.src = 'data:image/svg+xml;base64,${Buffer.from(source).toString('base64')}'; await img.decode()
    const c = document.createElement('canvas'); c.width = ${size}; c.height = ${height}
    const g = c.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(img, 0, 0, ${size}, ${height})
    return { png: c.toDataURL('image/png'), pixels: ${size <= 64} ? Array.from(g.getImageData(0, 0, ${size}, ${size}).data) : null }
  })()`)
  return { png: Buffer.from(png.split(',')[1], 'base64'), pixels }
}

function save(file, data) {
  const out = join(root, file)
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, data)
}

async function makeIcns(file) {
  const dir = mkdtempSync(join(tmpdir(), 'snowfall-icon-'))
  const set = join(dir, 'icon.iconset')
  mkdirSync(set)
  for (const shown of [16, 32, 128, 256, 512]) for (const scale of [1, 2]) {
    // 不放 1 倍的 16 和 32：macOS 26 会给它们套一圈灰底板，留给系统从大图缩小反而干净
    if (shown * scale < 32 || (shown === 32 && scale === 1)) continue
    writeFileSync(join(set, `icon_${shown}x${shown}${scale === 2 ? '@2x' : ''}.png`), (await render(mac(shown), shown * scale)).png)
  }
  mkdirSync(dirname(join(root, file)), { recursive: true })
  execFileSync('iconutil', ['-c', 'icns', set, '-o', join(root, file)])
  rmSync(dir, { recursive: true })
}

/** ICO：256 用 PNG，其余用未压缩位图，旧版 Windows 和安装程序都能读 */
async function makeIco(file) {
  const images = []
  for (const size of [16, 20, 24, 32, 40, 48, 64, 256]) {
    const { png, pixels } = await render(full(size), size)
    if (!pixels) { images.push({ size, data: png }); continue }
    const header = Buffer.alloc(40)
    header.writeUInt32LE(40, 0); header.writeInt32LE(size, 4); header.writeInt32LE(size * 2, 8)
    header.writeUInt16LE(1, 12); header.writeUInt16LE(32, 14)
    const colors = Buffer.alloc(size * size * 4)
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const from = (y * size + x) * 4
      const to = ((size - 1 - y) * size + x) * 4
      colors[to] = pixels[from + 2]; colors[to + 1] = pixels[from + 1]; colors[to + 2] = pixels[from]; colors[to + 3] = pixels[from + 3]
    }
    images.push({ size, data: Buffer.concat([header, colors, Buffer.alloc(Math.ceil(size / 32) * 4 * size)]) })
  }
  const head = Buffer.alloc(6 + images.length * 16)
  head.writeUInt16LE(1, 2); head.writeUInt16LE(images.length, 4)
  let offset = head.length
  images.forEach(({ size, data }, i) => {
    const at = 6 + i * 16
    head[at] = head[at + 1] = size % 256
    head.writeUInt16LE(1, at + 4); head.writeUInt16LE(32, at + 6)
    head.writeUInt32LE(data.length, at + 8); head.writeUInt32LE(offset, at + 12)
    offset += data.length
  })
  save(file, Buffer.concat([head, ...images.map((image) => image.data)]))
}

app.dock?.hide()
app.whenReady().then(async () => {
  win = new BrowserWindow({ show: false })
  await win.loadURL('data:text/html,<canvas></canvas>')
  await makeIcns('build/icon.icns')
  await makeIco('build/icon.ico')
  save('build/dmg.png', (await render(dmg, ...DMG)).png)
  save('build/dmg@2x.png', (await render(dmg, ...DMG.map((n) => n * 2))).png)
  // 托盘和浏览器工具栏都按 16 左右显示，大图只是给高分屏用的
  for (const [source, size, file] of [
    [template, 18, 'resources/trayTemplate.png'], [template, 36, 'resources/trayTemplate@2x.png'],
    [full(16), 32, 'resources/tray.png'], [full(16), 64, 'resources/tray@2x.png'],
    [full(16), 16, 'extension/icons/16.png'], [full(16), 32, 'extension/icons/32.png'],
    [full(48), 48, 'extension/icons/48.png'], [full(128), 128, 'extension/icons/128.png']
  ]) save(file, (await render(source, size)).png)
  app.quit()
}).catch((error) => { console.error(error); app.exit(1) })

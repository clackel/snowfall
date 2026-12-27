import { useState } from 'react'
import type { AppInfo, Settings } from '@shared/types'
import { when } from './format'

interface Props {
  info: AppInfo | null
  settings: Settings
  patch: (p: Partial<Settings>) => Promise<void>
  onToast: (s: string) => void
}

export function BrowserPage({ info, settings, patch, onToast }: Props) {
  const [folder, setFolder] = useState<string | null>(null)
  const seen = info?.extensionSeen
  const reveal = async (): Promise<void> => {
    const r = await window.api.exportExtension()
    if (r.ok) setFolder(r.value)
    else onToast(r.error)
  }
  return (
    <div className="page">
      <header className="drag"><h1>浏览器接管</h1></header>
      <section>
        <p className="status" data-ok={!!seen || undefined}>
          {info?.bridgePort === null
            ? '通信端口（17653–17657）均被占用，浏览器扩展无法连接。请关闭占用端口的程序，然后重新启动 Snowfall。'
            : seen ? `浏览器扩展已连接，最近通信时间：${when(seen)}` : '未检测到浏览器扩展'}
        </p>
        <label className="row">
          <span><b>接管浏览器下载</b><small>在浏览器中点击下载时，由 Snowfall 接管并进行多线程下载。Snowfall 未运行时，仍由浏览器下载。</small></span>
          <input type="checkbox" role="switch" checked={settings.browserTakeover} onChange={(e) => void patch({ browserTakeover: e.target.checked })} />
        </label>
        {settings.browserTakeover && (
          <label className="row">
            <span><b>下载前确认</b><small>开始下载前显示确认窗口，可修改文件名和保存位置。关闭此选项后将直接开始下载。</small></span>
            <input type="checkbox" role="switch" checked={settings.confirmTakeover} onChange={(e) => void patch({ confirmTakeover: e.target.checked })} />
          </label>
        )}
      </section>
      <section>
        <h2>安装浏览器扩展（支持 Chrome、Edge、Brave 等）</h2>
        <ol>
          <li>
            <button onClick={() => void reveal()}>打开扩展文件夹位置</button>
            <p>系统将打开所在位置，并选中 <code>Snowfall-Extension</code> 文件夹。</p>
            {folder && <p><code>{folder}</code> <button className="quiet" onClick={() => void window.api.copy(folder).then(() => onToast('路径已复制'))}>复制路径</button></p>}
          </li>
          <li>
            在浏览器地址栏中输入 <code>chrome://extensions</code>（Edge 为 <code>edge://extensions</code>），并启用“开发者模式”。
          </li>
          <li>
            将 <code>Snowfall-Extension</code> 文件夹拖动到扩展页面。如果无法拖动，请点击“加载已解压的扩展程序”，
            {window.platform === 'darwin' ? '按 ⌘⇧G 并粘贴上方路径' : '并在地址栏中粘贴上方路径'}。
          </li>
        </ol>
      </section>
      <section>
        <h2>使用方法</h2>
        <ul>
          <li>点击网页中的下载链接后，将显示 Snowfall 下载窗口，无需打开主窗口。</li>
          <li>将鼠标移到网页中的视频上，点击右上角的“使用 Snowfall 下载”。可在扩展窗口中关闭此按钮。</li>
          <li>扩展图标上的数字表示在当前网页中发现的视频和音频数量，点击图标可选择下载。</li>
          <li>在视频网站点击扩展图标，选择“下载本页视频”。登录状态将一并传递，适用于需要登录的视频。</li>
          <li>右键点击链接、图片或视频，选择“使用 Snowfall 下载”。</li>
          <li>Snowfall 未运行时，通过以上方式下载视频将自动启动 Snowfall。浏览器首次询问时，请勾选“始终允许”并点击“打开”。普通文件仍由浏览器下载。</li>
        </ul>
        <p className="hint">此扩展不支持 Safari。使用 Safari 时，请复制下载链接并粘贴到 Snowfall。</p>
      </section>
    </div>
  )
}

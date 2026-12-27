<div align="center">

<img src="docs/images/icon.png" width="112" alt="">

# Snowfall

适用于 Windows 和 macOS 的多线程下载器

[![Electron](https://img.shields.io/badge/Electron-2b2e3a?logo=electron&logoColor=9feaf9)](https://www.electronjs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![React](https://img.shields.io/badge/React-20232a?logo=react&logoColor=61dafb)](https://react.dev)
[![许可证](https://img.shields.io/github/license/clackel/snowfall?color=d9773f)](LICENSE)
[![平台](https://img.shields.io/badge/platform-Windows%20%7C%20macOS-7d3fc8)](#安装)
[![最新版本](https://img.shields.io/github/v/release/clackel/snowfall?color=1f6fe0)](https://github.com/clackel/snowfall/releases/latest)

[下载](https://github.com/clackel/snowfall/releases/latest) · [使用指南](docs/GUIDE.md) · [更新记录](CHANGELOG.md) · [反馈问题](https://github.com/clackel/snowfall/issues)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/main-dark.png">
  <img src="docs/images/main-light.png" width="860" alt="Snowfall 主窗口，正在下载两个文件">
</picture>

</div>

## 功能

<table>
<tr>
<td width="50%" valign="top">
<img src="docs/images/icons/speed.svg" width="18" align="absmiddle" alt=""> <b>多线程下载</b><br>
单个文件最多使用 32 条连接，动态分配分段，支持断点续传。下载链接过期后，可更换链接从原进度继续。
</td>
<td width="50%" valign="top">
<img src="docs/images/icons/browser.svg" width="18" align="absmiddle" alt=""> <b>浏览器接管</b><br>
在浏览器中点击下载，由 Snowfall 接管，并沿用网页的登录状态。
</td>
</tr>
<tr>
<td valign="top">
<img src="docs/images/icons/video.svg" width="18" align="absmiddle" alt=""> <b>视频下载</b><br>
粘贴视频链接，选择画质、音频或字幕；也可直接点击网页视频上的下载按钮。
</td>
<td valign="top">
<img src="docs/images/icons/torrent.svg" width="18" align="absmiddle" alt=""> <b>BT 下载</b><br>
支持磁力链接和种子文件，可选择需要的文件，下载完成后停止上传。
</td>
</tr>
<tr>
<td valign="top">
<img src="docs/images/icons/tasks.svg" width="18" align="absmiddle" alt=""> <b>任务管理</b><br>
优先下载、定时下载、分时段限速、文件校验、全部完成后睡眠或关机，以及可搜索的下载记录。
</td>
<td valign="top">
<img src="docs/images/icons/proxy.svg" width="18" align="absmiddle" alt=""> <b>代理</b><br>
默认优先直接连接，仅在无法连接时使用代理，也可按网站指定。
</td>
</tr>
</table>

<table>
<tr>
<td width="37%"><img src="docs/images/video.png" alt="新建下载窗口，可选择画质和字幕"></td>
<td width="63%"><img src="docs/images/button.png" alt="网页视频右上角的下载按钮"></td>
</tr>
<tr>
<td align="center">选择画质和字幕</td>
<td align="center">网页视频上的下载按钮</td>
</tr>
</table>

## 支持范围

| | 支持 | 不支持 |
| --- | --- | --- |
| **浏览器** | Chrome、Edge、Brave 等 Chromium 内核浏览器 | Safari、Firefox（可复制链接后粘贴下载） |
| **视频** | YouTube、哔哩哔哩、抖音、X 等网站 | 受版权保护（DRM）的视频、正在进行的直播 |
| **链接** | HTTP、HTTPS、磁力链接、种子文件 | 仅包含 v2 信息的种子 |

受版权保护的视频包括 Netflix，以及爱奇艺、腾讯视频、优酷的会员内容。请仅下载您有权保存的内容。

## 安装

1. 在[发布页](https://github.com/clackel/snowfall/releases/latest)下载对应的安装包：

   | 系统 | 文件 |
   | --- | --- |
   | Windows 10 / 11（64 位） | `Snowfall-版本号-win-x64.exe` |
   | macOS 13 及以上（Apple 芯片） | `Snowfall-版本号-mac-arm64.dmg` |
   | macOS 13 及以上（Intel） | `Snowfall-版本号-mac-x64.dmg` |

2. 首次打开。安装包尚未使用开发者证书签名，系统会进行拦截：

   - **Windows**：在 SmartScreen 提示中点击“更多信息 > 仍要运行”。
   - **macOS**：关闭提示后，前往“系统设置 > 隐私与安全性”，点击“仍要打开”。

3. 按照应用内“浏览器接管”页面中的步骤安装浏览器扩展。

## 使用

- **文件**：在浏览器中点击下载，或复制链接后在 Snowfall 中按 `Ctrl+V` / `⌘V`。
- **视频**：复制视频页面的链接并粘贴，或播放视频后点击右上角的“使用 Snowfall 下载”。
- **BT**：粘贴磁力链接，或将种子文件拖入窗口。

各项功能的详细说明见[使用指南](docs/GUIDE.md)。

## 隐私

- 不收集任何使用数据。下载记录、设置和登录状态仅保存在本机。
- 启动后及之后每天连接 GitHub 检查一次新版本，不发送下载记录等信息，可在“设置 > 关于”中关闭。
- 网站的 Cookie 在任务完成后立即清除；未完成的任务会保留 Cookie 用于续传。
- 扩展仅在本机识别网页中的视频地址，在您点击下载后才发送给本机的 Snowfall。
- 手动填写的代理密码以明文保存在本机的数据库中，仅当前系统用户可读。

## 反馈与贡献

- **问题和建议**：请提交至 [Issues](https://github.com/clackel/snowfall/issues)，并注明系统版本、Snowfall 版本和重现步骤。下载链接可能包含登录信息，请在公开前删去相关参数。
- **代码**：欢迎提交 Pull Request。改动较大时，请先在 Issues 中讨论；提交前请确认 `npm test` 和 `npm run typecheck` 均已通过。

在本机运行需要 Node.js 22.13 以上：

```bash
npm install
npm run dev
```

目录结构、测试和打包方法见[开发说明](docs/DEVELOPMENT.md)。

## 许可证

源码以 [MIT 许可证](LICENSE)发布。安装包内含 yt-dlp、FFmpeg 等组件，其许可证见[第三方组件](THIRD_PARTY_NOTICES.md)。

## 致谢

[yt-dlp](https://github.com/yt-dlp/yt-dlp) · [FFmpeg](https://ffmpeg.org) · [WebTorrent](https://webtorrent.io) · [Electron](https://www.electronjs.org) · [Lucide](https://lucide.dev)

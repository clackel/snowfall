<div align="center">

<img src="docs/images/icon.png" width="112" alt="">

# Snowfall

适用于 Windows 和 macOS 的多线程下载器

[下载](https://github.com/clackel/snowfall/releases/latest) · [使用指南](docs/GUIDE.md) · [更新记录](CHANGELOG.md)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/main-dark.png">
  <img src="docs/images/main-light.png" width="860" alt="Snowfall 主窗口，正在下载两个文件">
</picture>

</div>

## 功能

- **多线程下载**：单个文件最多使用 32 条连接，动态分配分段，支持断点续传；下载链接过期后，可更换链接从原进度继续
- **浏览器接管**：在 Chrome、Edge、Brave 中点击下载，由 Snowfall 接管，并沿用网页的登录状态
- **视频下载**：粘贴 YouTube、哔哩哔哩、抖音、X 等网站的链接，选择画质、音频或字幕；也可直接点击网页视频上的下载按钮
- **BT 下载**：支持磁力链接和种子文件，可选择需要的文件，下载完成后停止上传
- **任务管理**：优先下载、定时下载、分时段限速、文件校验、全部完成后睡眠或关机，以及可搜索的下载记录
- **代理**：默认优先直接连接，仅在无法连接时使用代理，也可按网站指定

<table>
<tr>
<td width="50%"><img src="docs/images/video.png" alt="新建下载窗口，可选择画质和字幕"></td>
<td width="50%"><img src="docs/images/button.png" alt="网页视频右上角的下载按钮"></td>
</tr>
<tr>
<td align="center">选择画质和字幕</td>
<td align="center">网页视频上的下载按钮</td>
</tr>
</table>

## 安装

在[发布页](https://github.com/clackel/snowfall/releases/latest)下载对应的安装包：

| 系统 | 文件 |
| --- | --- |
| Windows 10 / 11（64 位） | `Snowfall-版本号-win-x64.exe` |
| macOS 13 及以上（Apple 芯片） | `Snowfall-版本号-mac-arm64.dmg` |
| macOS 13 及以上（Intel） | `Snowfall-版本号-mac-x64.dmg` |

安装包尚未使用开发者证书签名，首次打开时系统会进行拦截：

- **Windows**：在 SmartScreen 提示中点击“更多信息 > 仍要运行”。
- **macOS**：关闭提示后，前往“系统设置 > 隐私与安全性”，点击“仍要打开”。

安装后，按照应用内“浏览器接管”页面中的步骤安装浏览器扩展。

## 隐私

- 不收集任何使用数据。下载记录、设置和登录状态仅保存在本机。
- 启动后及之后每天连接 GitHub 检查一次新版本，不发送下载记录等信息，可在“设置 > 关于”中关闭。
- 网站的 Cookie 在任务完成后立即清除；未完成的任务会保留 Cookie 用于续传。
- 扩展仅在本机识别网页中的视频地址，在您点击下载后才发送给本机的 Snowfall。
- 手动填写的代理密码以明文保存在本机的数据库中，仅当前系统用户可读。

## 不支持的内容

- 受版权保护（DRM）的视频，例如 Netflix 以及爱奇艺、腾讯视频、优酷的会员内容
- 正在进行的直播
- 在 Safari、Firefox 中接管下载

请仅下载您有权保存的内容。

## 开发

需要 Node.js 22.13 以上：

```bash
npm install
npm run dev
```

项目使用 Electron、TypeScript 和 React。目录结构、测试和打包方法见[开发说明](docs/DEVELOPMENT.md)。

## 许可证

源码以 [MIT 许可证](LICENSE)发布。安装包内含 yt-dlp、FFmpeg 等组件，其许可证见[第三方组件](THIRD_PARTY_NOTICES.md)。

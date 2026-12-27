# 开发说明

需要 Node.js 22.13 以上。

```bash
npm install
npx install-electron   # 如果 npm 没有自动下载 Electron
npm run dev            # 首次会下载 yt-dlp 和 ffmpeg，并校验 SHA-256
npm test
npm run dist:mac
npm run dist:win       # 可以在 Mac 上打包
```

## 结构

| 路径 | 内容 |
| --- | --- |
| `src/main/engine/` | 下载引擎：动态分段、断点、限速、代理、跳转 |
| `src/main/manager.ts` | 任务队列、调度、接管判断 |
| `src/main/finish.ts`、`power.ts` | 全部完成后的倒计时，以及睡眠和关机 |
| `src/main/subtitles.ts`、`verify.ts` | 字幕的语言列表，文件校验 |
| `src/main/same-file.ts` | 链接过期后，核对新链接是否为同一个未完成的文件 |
| `src/main/jobs.ts` | 文件任务和视频任务的完整流程 |
| `src/torrent/`、`src/main/torrents.ts` | BT 下载：独立进程、选择网卡、校验与续传 |
| `src/main/tools.ts`、`video.ts` | 调用 yt-dlp / ffmpeg，清晰度选择 |
| `src/main/updates.ts` | 检查 Snowfall 的新版本 |
| `src/main/store.ts` | SQLite 下载记录与设置 |
| `src/main/window.ts` | 主窗口和下载小窗口 |
| `src/main/bridge.ts` | 给浏览器扩展用的本机接口（只认自家扩展） |
| `src/renderer/` | 界面（React），动效集中在 `motion.tsx` 和 `styles.css`，会跟随系统的“减弱动态效果”设置关闭 |
| `electron-builder.yml` 中的 `protocols` | `magnet:` 磁力链接，以及扩展用来启动 Snowfall 的 `snowfall:`（仅用于启动，忽略链接中的其他内容） |
| `extension/` | 浏览器扩展（Manifest V3）：`background.js` 接管下载，`media.js` 识别网页中的视频，`button.js` 是视频上的下载按钮 |
| `build/installer.nsh`、`build/window.nsh` | Windows 的安装窗口和卸载窗口（NSIS + GDI+） |
| `scripts/fetch-tools.mjs`、`licenses.mjs` | 下载 yt-dlp 和 ffmpeg，汇总第三方许可证 |
| `scripts/check-bundle.cjs`、`smoke.mjs` | 打包后的检查，以及发布前的启动检查 |
| `scripts/release.mjs`、`release-notes.md` | 在本机测试、打包并发布，以及发布页的下载说明 |
| `scripts/make-icons.cjs` | 生成所有图标，以及 Mac 安装窗口的背景（`build/dmg.png`） |

## 下载引擎

1. 一个文件最多用 32 条独立的 TCP 连接同时下载，绕开单连接限速。
2. 动态分段：先完成的线程会分走剩余最多的那一段的一半，避免最后只剩一条线程。
3. 明显偏慢的连接会自动更换；服务器限制连接数时自动减少，之后再逐步恢复。
4. 视频的音轨和画面也走同一个引擎，切片流则并发下载切片。

如果带宽本来就能被单条连接跑满，多线程不会更快。

## 发布

1. 修改 `package.json` 和 `extension/manifest.json` 中的版本号，在 `CHANGELOG.md` 中写明改动。
2. 依赖有变动时运行 `npm run licenses`；更换 yt-dlp 或 ffmpeg 时，更新 `THIRD_PARTY_NOTICES.md`。
3. 提交后在 Mac 上运行 `npm run release`：依次测试、打包三个平台的安装包、检查镜像和签名，并实际启动 macOS 的两个版本。安装包放在 `release/`。
4. 推送与版本号相同的标签，例如 `v1.4.0`，再运行 `npm run release -- --publish`：上传安装包（共约 560 MB），核对无误后公开发布页。中断后可重新运行，已上传的文件不会重复上传。

尚未完成的事项：

- **签名**：macOS 需要 Apple Developer 证书并公证，配置后删除 `electron-builder.yml` 中的 `identity: '-'`；Windows 需要代码签名证书。
- **扩展上架**：Chrome 商店会分配新的扩展 ID，需要加入 `src/shared/bridge.ts` 的 `EXTENSION_IDS`。

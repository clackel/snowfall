# 第三方组件

Snowfall 的源码以 [MIT 许可证](LICENSE)发布。安装包中还包含以下组件，它们各自遵循原有的许可证。

| 组件 | 用途 | 许可证 | 源码 |
| --- | --- | --- | --- |
| [Electron](https://github.com/electron/electron) | 应用框架 | MIT；其中的 Chromium 等组件见安装包内的 `LICENSES.chromium.html` | 同左 |
| [yt-dlp](https://github.com/yt-dlp/yt-dlp) | 解析视频网站 | Unlicense；打包版整体为 GPL-3.0-or-later，各组件见 `yt-dlp/_internal/THIRD_PARTY_LICENSES.txt` | [2026.12.12](https://github.com/yt-dlp/yt-dlp/releases/tag/2026.12.12) |
| [FFmpeg](https://ffmpeg.org) | 合并音视频、转换格式 | [GPL-3.0](licenses/GPL-3.0.txt) | 见下表 |
| npm 组件 | 网络、BT 和界面 | 见 [npm-packages.txt](licenses/npm-packages.txt) | 见各组件主页 |

FFmpeg 和 yt-dlp 是独立的程序，由 Snowfall 作为单独的进程调用。安装包中的文件与下列发布页提供的一致，未作修改：

| 安装包 | FFmpeg 构建 | 构建脚本和源码 |
| --- | --- | --- |
| Mac（Apple 芯片） | [jellyfin-ffmpeg 8.1.3-2](https://github.com/jellyfin/jellyfin-ffmpeg/releases/tag/v8.1.3-2) | [jellyfin/jellyfin-ffmpeg](https://github.com/jellyfin/jellyfin-ffmpeg/tree/v8.1.3-2) |
| Mac（Intel）、Windows | [ffmpeg-static b6.1.1](https://github.com/eugeneware/ffmpeg-static/releases/tag/b6.1.1) | [eugeneware/ffmpeg-static](https://github.com/eugeneware/ffmpeg-static/tree/b6.1.1)、[FFmpeg 源码](https://ffmpeg.org/download.html#releases) |

安装后，以上许可证位于应用的 `Resources/licenses`（macOS）或 `resources\licenses`（Windows）文件夹中。

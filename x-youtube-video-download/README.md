# DownloadApp Chrome Extension

通过 Chrome 扩展探测页面视频并调用本地下载服务完成 HLS / MP4 / 直链下载。
**所有依赖均自包含在本目录内，不依赖外部项目。**

## 功能

1. **页面探测** -- 点击扩展图标，自动探测当前页面中的视频资源（M3U8、MP4、DASH 等）。
2. **候选列表** -- 展示探测到的所有候选，包括平台、类型、分辨率、码率和评分。
3. **一键下载** -- 选择候选后点击下载，由本地 Native Host 完成：
   - HLS 主清单/媒体清单解析
   - 多线程分片下载
   - AES-128 解密
   - 音视频混流（ffmpeg）
   - YouTube / Twitter / Bilibili 直接下载（yt-dlp）
4. **进度与日志** -- 实时显示下载进度和详细日志，支持取消任务。

## 架构

```
Chrome Extension (JS)                Native Host (Python, self-contained)
+-- content.js      --page URL-->    +-- downloadapp_host.py
+-- background.js    --Native-->     +-- core/
+-- popup.js        --Messaging-->   |   +-- downloader.py (HlsDownloader)
+-- popup.html                       |   +-- direct_downloader.py
                                     |   +-- probe.py
                                     |   +-- extractors/ (YouTube, Bilibili)
                                     |   +-- parsers/ (DASH)
                                     |   +-- hls.py, merge.py, models.py...
```

核心逻辑全部位于 `native-host/core/` 内，通过 Native Messaging 与扩展通信。

## 安装

### 1. 系统依赖

确保已安装 ffmpeg 和 yt-dlp：

```bash
ffmpeg -version
yt-dlp --version
```

### 2. 安装 Native Host

```bash
cd native-host
./install_host.sh
```

脚本会自动：
- 在 `native-host/.venv/` 创建 Python 虚拟环境
- 安装所需 Python 依赖（requests, pycryptodome）
- 更新 shebang 指向本地 venv
- 将 `com.signalfoundry.downloadapp.json` 写入 Chrome 的 `NativeMessagingHosts` 目录

### 3. 加载扩展

1. 打开 Chrome，进入 `chrome://extensions/`
2. 开启右上角「开发者模式」
3. 点击「加载已解压的扩展程序」
4. 选择本目录（`x-youtube-video-download/`）
5. 扩展 ID 固定为 `lnbmpcpenlogffmnbckimmoebnjbfnpb`（manifest 中已固定 key）

### 4. 验证

打开任意包含视频的页面，点击扩展图标，点击「探测视频」。

## 文件说明

| 文件 | 说明 |
|---|---|
| `manifest.json` | Manifest V3，声明权限和入口 |
| `content.js` | 内容脚本，提取 video 标签、全局变量、Performance 资源 |
| `background.js` | Service Worker，拦截媒体请求、管理 Native Port |
| `popup.html/js/css` | 弹出窗口 UI，探测、列表、下载、进度、日志 |
| `icons/` | 扩展图标 |
| `native-host/downloadapp_host.py` | Native Messaging Host，stdio JSON 协议 |
| `native-host/core/` | 核心下载/探测模块（自包含，无外部依赖） |
| `native-host/requirements.txt` | Python 依赖列表 |
| `native-host/install_host.sh` | 安装脚本（自动创建本地 venv） |
| `native-host/com.signalfoundry.downloadapp.json` | Native Host 配置模板 |

## 卸载

1. 在 `chrome://extensions/` 中移除扩展
2. 删除 Native Host manifest：
   - macOS: `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.signalfoundry.downloadapp.json`
   - Linux: `~/.config/google-chrome/NativeMessagingHosts/com.signalfoundry.downloadapp.json`
3. 可选：删除 `native-host/.venv/` 目录

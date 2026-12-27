# DownloadApp Chrome Extension

通过 Chrome 扩展探测页面正文视频与图片资源，并调用本地下载服务完成 HLS / MP4 / 平台直下与原图下载。
**所有依赖均自包含在本目录内，不依赖外部项目。**

## 功能

1. **正文范围探测** -- 自动识别页面正文容器（如 article、main、X primaryColumn、YouTube primary 等），过滤左右侧边栏、广告位、推荐列表、导航栏、小图标与头像，视频与图片扫描均生效。
2. **紧凑候选列表** -- Videos 与 Images 双标签页，采用紧凑横向条目和小尺寸缩略图，展示序号、名称/文件名、尺寸或清晰度、时长与采集时间，支持「主要 / 全部」筛选与全选。
3. **一键单下与批量队列下载** -- 由本地 Native Host 完成：
   - HLS 主清单/媒体清单解析、多线程分片下载、AES-128 解密与音视频混流（ffmpeg）
   - YouTube / Twitter(X) / Bilibili 视频直下（yt-dlp），YouTube 支持清晰度选择
   - 正文原图下载（自动识别真实格式扩展名、支持代理开关与 403 无 Referer 重试、自动去重命名，未连接本地服务时回退浏览器下载）
4. **进度与日志** -- 实时显示下载进度、诊断日志，支持取消任务。

## 架构

```
Chrome Extension (JS)                  Native Host (Python, self-contained)
+-- content/main-content.js            +-- downloadapp_host.py
+-- content.js      --page media-->    +-- core/
+-- background.js   --Native-->        |   +-- downloader.py (HlsDownloader)
+-- popup.html / popup.js              |   +-- direct_downloader.py
+-- popup/                             |   +-- image_downloader.py
    +-- candidates.js, download.js     |   +-- probe.py
    +-- ui.js, utils.js                |   +-- extractors/ (YouTube, Bilibili)
    +-- base.css, components.css       |   +-- parsers/ (DASH)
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
| `content/main-content.js` | 正文容器识别、侧边栏与广告推荐过滤、正文图片与视频提取 |
| `content.js` | 内容脚本，汇总正文视频/图片、分集信息与 Apple CMS 解析 |
| `background.js` | Service Worker，拦截媒体请求、过滤广告域名、管理 Native Port |
| `popup.html` / `popup.js` / `popup/` | 弹出窗口 UI，紧凑双标签列表、筛选、队列下载、进度与日志 |
| `icons/` | 扩展图标 |
| `native-host/downloadapp_host.py` | Native Messaging Host，stdio JSON 协议 |
| `native-host/core/` | 核心视频与图片下载/探测模块（自包含，无外部依赖） |
| `native-host/requirements.txt` | Python 依赖列表 |
| `native-host/install_host.sh` | 安装脚本（自动创建本地 venv） |
| `native-host/com.signalfoundry.downloadapp.json` | Native Host 配置模板 |
| `tests/` | JS 与 Python 自动化测试（正文过滤、X 推文图片与图片下载器） |

## 卸载

1. 在 `chrome://extensions/` 中移除扩展
2. 删除 Native Host manifest：
   - macOS: `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.signalfoundry.downloadapp.json`
   - Linux: `~/.config/google-chrome/NativeMessagingHosts/com.signalfoundry.downloadapp.json`
3. 可选：删除 `native-host/.venv/` 目录

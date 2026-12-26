# MD 软件 · 简墨

本地 Markdown 读写器：**能读能写、排版好看**。Windows / macOS 桌面应用，单文件运行，无需联网。

## 特性

- **三种视图**：分屏（左写右看）/ 纯编辑 / 纯阅读，一键切换，记住上次选择
- **多标签页**：同时打开多篇文档，标签栏切换
- **原路径读写**：UTF-8 / GBK / GB2312 自动识别，按原编码写回，不改动内容
- **目录树**：侧边栏递归浏览文件夹，点击即开
- **大纲抽屉**：按层级树形展示标题，一键跳转（编辑模式定位到源码行，阅读/分屏模式滚动预览）
- **全文搜索**：文件夹递归搜索文件名 + 内容 / 飞书链接，结果可复制、可存盘
- **查找替换**：正文查找 / 替换，支持正则、大小写，全部替换
- **排版精良**：舒适的中文字体、行高、标题层级、代码块、表格样式；明暗双主题
- **细节**：字数 / 行数统计、最近打开、拖入文件、图片灯箱、原生剪贴板复制
- **自动保存**：停止输入约 1 秒后写盘（可开关）

## 快速开始

### 方式一：运行打包好的桌面程序（推荐）

从 Releases 下载对应平台的安装包（Windows `MD软件.exe` / macOS `MD软件`），或按下方「打包」自行构建。双击 `.md` 文件即可关联打开。

### 方式二：从源码运行

```bash
pip install pywebview
python gui.py            # 启动桌面窗口（Windows 依赖 WebView2；macOS 用系统自带 WKWebView）
python app.py            # 无窗口环境回退：本地服务 + 浏览器，http://127.0.0.1:8777/
```

## 打包为桌面应用

Windows（生成单文件 `MD软件.exe`）：

```bash
pip install pyinstaller pywebview
python -m PyInstaller --noconfirm --onefile --windowed \
  --name "MD软件" --add-data "static;static" \
  --collect-submodules webview --collect-data webview gui.py
```

Windows 下也可直接双击 `build_exe.bat`（需预先建好虚拟环境并装好上述依赖）。

macOS（生成单文件可执行 `dist/MD软件`，注意 `--add-data` 分隔符为冒号）：

```bash
pip install pyinstaller pywebview
python3 -m PyInstaller --noconfirm --onefile --windowed \
  --name "MD软件" --add-data "static:static" \
  --collect-submodules webview --collect-data webview gui.py
```

macOS 下也可直接执行 `bash build_mac.command`（脚本会自动补装依赖）。

构建产物为单文件、零安装。Windows 若缺少 WebView2 运行时，程序会自动回退为浏览器模式；macOS 使用系统自带 WKWebView，无需额外运行时。

## 快捷键

| 快捷键 | 功能 |
| --- | --- |
| `Ctrl/Cmd + S` | 保存 |
| `Ctrl/Cmd + F` | 查找 / 替换 |
| `Ctrl/Cmd + O` | 打开文件 / 文件夹 |

## 目录结构

```
md软件/
├─ gui.py               # 桌面端入口（pywebview 原生窗口 + 单实例 IPC + 原生剪贴板）
├─ app.py               # 浏览器回退模式（本地 HTTP 服务）+ 跨平台数据目录
├─ build_exe.bat        # Windows 一键打包
├─ build_mac.command    # macOS 一键打包
├─ welcome.md           # 演示文档
├─ static/              # 前端（由 gui.py 内联打包进桌面应用）
│  ├─ index.html
│  ├─ style.css
│  ├─ app.js
│  ├─ marked.min.js     # Markdown 解析（MIT）
│  └─ purify.min.js     # HTML 净化（Apache-2.0 / MPL-2.0）
└─ README.md
```

## 技术说明

- **架构**：Python（pywebview）承载窗口，前端为原生 JS（无框架），打包为单文件应用。`gui.py` 将 `static/` 内联进 HTML，桌面端不依赖任何 HTTP 服务。
- **跨平台**：Windows 用 WebView2 + Win32 剪贴板/回收站；macOS 用自带 WKWebView + pbcopy/废纸篓（Finder）。偏好与缓存统一存应用数据目录（`%LOCALAPPDATA%\MD软件` / `~/Library/Application Support/MD软件`）。
- **安全**：文件操作仅在本地进行，服务只监听 `127.0.0.1`；预览 HTML 经 DOMPurify 净化。
- **单实例**：端口 18777 上的 IPC 保证同时只有一个实例，双击 `.md` 自动在已开窗口中开新标签页。
- **编码**：打开时自动探测 UTF-8 / GBK / GB2312，保存时按原编码写回。
- **文件关联**：Windows 运行 `关联md文件.bat` 写入用户注册表；macOS 无需脚本——Finder 中右键 `.md` 文件 →「打开方式」→ 选择本应用并勾选「始终」。

## 开源许可

本项目基于 **MIT License** 开源，见 [LICENSE](LICENSE)。

内置第三方组件遵循其各自许可：
- [marked](https://github.com/markedjs/marked) — MIT
- [DOMPurify](https://github.com/cure53/DOMPurify) — Apache-2.0 / MPL-2.0

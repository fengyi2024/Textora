# MD 软件 · 简墨

本地 Markdown 读写器：**能读能写、排版好看**。Windows 桌面应用，单文件运行，无需联网。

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

从 Releases 下载 `MD软件.exe`，或按下方「打包」自行构建。双击 `.md` 文件即可关联打开。

### 方式二：从源码运行

```bash
pip install pywebview
python gui.py            # 启动桌面窗口（依赖系统 WebView2）
python app.py            # 无 WebView2 时回退：本地服务 + 浏览器，http://127.0.0.1:8777/
```

## 打包为单文件 EXE

```bash
pip install pyinstaller pywebview
python -m PyInstaller --noconfirm --onefile --windowed \
  --name "MD软件" --add-data "static;static" \
  --collect-submodules webview --collect-data webview gui.py
```

Windows 下也可直接双击 `build_exe.bat`（需预先建好虚拟环境并装好上述依赖）。

构建产物 `dist/MD软件.exe` 为单文件、零安装。若系统缺少 WebView2 运行时，程序会自动回退为浏览器模式。

## 快捷键

| 快捷键 | 功能 |
| --- | --- |
| `Ctrl/Cmd + S` | 保存 |
| `Ctrl/Cmd + F` | 查找 / 替换 |
| `Ctrl/Cmd + O` | 打开文件 / 文件夹 |

## 目录结构

```
md软件/
├─ gui.py            # 桌面端入口（pywebview 原生窗口 + 单实例 IPC + 原生剪贴板）
├─ app.py            # 浏览器回退模式（本地 HTTP 服务）
├─ build_exe.bat     # Windows 一键打包
├─ welcome.md        # 演示文档
├─ static/           # 前端（由 gui.py 内联打包进 exe）
│  ├─ index.html
│  ├─ style.css
│  ├─ app.js
│  ├─ marked.min.js  # Markdown 解析（MIT）
│  └─ purify.min.js  # HTML 净化（Apache-2.0 / MPL-2.0）
└─ README.md
```

## 技术说明

- **架构**：Python（pywebview / WebView2）承载窗口，前端为原生 JS（无框架），打包为单文件 exe。`gui.py` 将 `static/` 内联进 HTML，桌面端不依赖任何 HTTP 服务。
- **安全**：文件操作仅在本地进行，服务只监听 `127.0.0.1`；预览 HTML 经 DOMPurify 净化。
- **单实例**：端口 18777 上的 IPC 保证同时只有一个实例，双击 `.md` 自动在已开窗口中开新标签页。
- **编码**：打开时自动探测 UTF-8 / GBK / GB2312，保存时按原编码写回。

## 开源许可

本项目基于 **MIT License** 开源，见 [LICENSE](LICENSE)。

内置第三方组件遵循其各自许可：
- [marked](https://github.com/markedjs/marked) — MIT
- [DOMPurify](https://github.com/cure53/DOMPurify) — Apache-2.0 / MPL-2.0

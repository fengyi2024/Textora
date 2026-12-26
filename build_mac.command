#!/bin/bash
# macOS 一键打包 MD 软件（简墨）——单文件可执行
# 用法：在终端执行  bash build_mac.command  （需先安装 pyinstaller、pywebview）
set -e
cd "$(dirname "$0")"

if ! python3 -c "import PyInstaller" 2>/dev/null || ! python3 -c "import webview" 2>/dev/null; then
  echo "未安装依赖，正在安装 pyinstaller + pywebview ..."
  python3 -m pip install --upgrade pyinstaller pywebview
fi

echo "正在构建 macOS 版（可能需要 1~3 分钟）..."
python3 -m PyInstaller --noconfirm --clean --onefile --windowed \
  --name "MD软件" \
  --add-data "static:static" \
  --hidden-import webview \
  --collect-submodules webview \
  --collect-data webview \
  gui.py

if [ -f "dist/MD软件" ]; then
  chmod +x "dist/MD软件"
  echo
  echo "构建完成：dist/MD软件"
  echo "运行方式：终端执行  ./dist/MD软件  ，或在 Finder 中双击。"
  echo "[提示] 首次运行若被 Gatekeeper 拦截：「系统设置 - 隐私与安全性 - 仍要打开」。"
  echo "[提示] macOS 使用系统自带 WKWebView，无需额外运行时。"
else
  echo "[失败] 未生成 dist/MD软件，请检查上面的报错。"
  exit 1
fi

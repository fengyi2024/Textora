@echo off
chcp 65001 >nul
setlocal
set PYENV=C:\Users\Administrator\.workbuddy\binaries\python\envs\default
set PY=%PYENV%\Scripts\python.exe

cd /d "%~dp0"

if not exist "%PY%" (
    echo [错误] 未找到虚拟环境 Python：%PY%
    echo 请先运行：python -m venv %PYENV% 并安装 pyinstaller、pywebview
    goto :end
)

echo 正在构建单文件 EXE（可能需要 1~2 分钟）...
"%PY%" -m PyInstaller --noconfirm --onefile --windowed ^
  --name "MD软件" ^
  --add-data "static;static" ^
  --hidden-import webview ^
  --collect-submodules webview ^
  --collect-data webview ^
  gui.py

if exist "dist\MD软件.exe" (
    echo.
    echo 构建完成：dist\MD软件.exe
) else (
    echo.
    echo [失败] 未生成 dist\MD软件.exe，请检查上面的报错。
)

:end
pause

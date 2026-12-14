@echo off
chcp 65001 >nul
rem 一键把 .md / .markdown 关联到 MD 软件（仅写入当前用户注册表，无需管理员）
rem
rem 设计要点（避免“换版后双击打不开”）：
rem   真正打开文件的总是 dist\MD软件.exe（活体名恒定）。
rem   但 Explorer 的 UserChoice 可能指向某个“版本号 ProgID”（如
rem   Applications\MD软件_new.exe），其 open 命令里写死了旧 exe 名。
rem   这里除了设置默认类 MD软件.md 之外，还会把已知的版本号 ProgID 的
rem   open 命令“重定向”到当前活体 exe，从而保证双击始终可用。

set "EXE=%~dp0dist\MD软件.exe"
if not exist "%EXE%" set "EXE=%~dp0MD软件.exe"
if not exist "%EXE%" (
  echo [错误] 未找到 MD软件.exe，请把本脚本放在项目根目录或 dist 目录。
  pause
  exit /b 1
)

rem 1) 默认类 MD软件.md -> 活体 exe（UserChoice 不存在时的回退项）
reg add "HKCU\Software\Classes\MD软件.md" /ve /d "Markdown 文档 (MD软件)" /f >nul
reg add "HKCU\Software\Classes\MD软件.md\DefaultIcon" /ve /d "\"%EXE%\",0" /f >nul
reg add "HKCU\Software\Classes\MD软件.md\shell\open\command" /ve /d "\"%EXE%\" \"%%1\"" /f >nul
reg add "HKCU\Software\Classes\.md" /ve /d "MD软件.md" /f >nul
reg add "HKCU\Software\Classes\.markdown" /ve /d "MD软件.md" /f >nul

rem 2) 把已知的“版本号 ProgID”打开命令重定向到活体 exe，
rem    避免 UserChoice 指向旧 exe 名导致双击无反应。
for %%P in (MD软件_new MD软件_new2 MD软件_new3) do (
  reg add "HKCU\Software\Classes\Applications\%%P.exe\shell\open\command" /ve /d "\"%EXE%\" \"%%1\"" /f >nul
)

echo.
echo 完成！.md / .markdown 已关联到 MD 软件。
echo 活体程序：%EXE%
echo.
echo [提示] 如果双击仍没反应，多半是系统记住了“打开方式-始终”指向某个旧 exe：
echo   右键 .md 文件 - 打开方式 - 选择上面这个 MD软件.exe 并勾选“始终”，即可彻底修正。
echo.
pause

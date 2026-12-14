@echo off
chcp 65001 >nul
rem 取消 MD 软件的 .md 文件关联（仅当前用户）

reg delete "HKCU\Software\Classes\MD软件.md" /f >nul 2>&1
reg delete "HKCU\Software\Classes\.md" /ve /f >nul 2>&1
reg delete "HKCU\Software\Classes\.markdown" /ve /f >nul 2>&1

echo 已取消关联。之后双击 .md 会由 Windows 重新询问打开方式。
pause

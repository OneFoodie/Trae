@echo off
setlocal
set "EXE=%~dp0apps\desktop\src-tauri\target\debug\loom-desktop.exe"
if not exist "%EXE%" (
  echo 未找到 Loom 桌面程序，请先构建：
  echo   npm run tauri --workspace @loom/desktop -- build --debug --no-bundle
  pause
  exit /b 1
)
start "" "%EXE%"

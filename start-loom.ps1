param(
  [switch]$Tauri,
  [switch]$NoBrowser,
  [int]$Port = 0
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
Set-Location $root

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Host '未找到 Node.js，请先安装 Node.js 22+：https://nodejs.org/' -ForegroundColor Red
  exit 1
}

if ($Port -le 0) {
  $Port = if ($env:LOOM_UI_PORT) { [int]$env:LOOM_UI_PORT } else { 8787 }
}
$env:LOOM_UI_PORT = "$Port"
$url = "http://127.0.0.1:$Port"

if (-not (Test-Path (Join-Path $root 'node_modules'))) {
  Write-Host '首次运行，正在安装依赖（npm install）...' -ForegroundColor Cyan
  & npm install --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) {
    Write-Host '依赖安装失败，请检查网络后重试。' -ForegroundColor Red
    exit 1
  }
}

function Test-LoomReady {
  try {
    $resp = Invoke-WebRequest "$url/api/state" -UseBasicParsing -TimeoutSec 1
    return $resp.StatusCode -eq 200
  } catch {
    return $false
  }
}

if (Test-LoomReady) {
  Write-Host "Loom 已在运行：$url" -ForegroundColor Green
  if (-not $NoBrowser) { Start-Process $url | Out-Null }
  exit 0
}

if ($Tauri) {
  $exe = Join-Path $root 'apps\desktop\src-tauri\target\debug\loom-desktop.exe'
  if (-not (Test-Path $exe)) {
    Write-Host "未找到 Tauri exe：$exe" -ForegroundColor Red
    Write-Host '请先运行：npm run tauri --workspace @loom/desktop build -- --debug --no-bundle' -ForegroundColor Yellow
    exit 1
  }
  $server = Start-Process -FilePath 'node' -ArgumentList '--import', 'tsx', 'apps/desktop/server/server.ts' `
    -WorkingDirectory $root -WindowStyle Hidden -PassThru
  try {
    $ready = $false
    for ($i = 0; $i -lt 40; $i++) {
      if (Test-LoomReady) { $ready = $true; break }
      Start-Sleep -Milliseconds 500
    }
    if (-not $ready) {
      Write-Host 'Loom 桥接服务启动超时。' -ForegroundColor Red
      exit 1
    }
    Write-Host "Loom 已就绪：$url ，正在打开桌面窗口..." -ForegroundColor Green
    $app = Start-Process -FilePath $exe -PassThru
    Wait-Process -Id $app.Id
  } finally {
    if ($server -and -not $server.HasExited) { Stop-Process -Id $server.Id -Force }
  }
  exit 0
}

if (-not $NoBrowser) {
  $opener = Start-Job -ScriptBlock {
    param($target)
    for ($i = 0; $i -lt 40; $i++) {
      try {
        $resp = Invoke-WebRequest "$target/api/state" -UseBasicParsing -TimeoutSec 1
        if ($resp.StatusCode -eq 200) {
          Start-Process $target | Out-Null
          break
        }
      } catch {
        # 等待服务就绪
      }
      Start-Sleep -Milliseconds 500
    }
  } -ArgumentList $url
}

Write-Host "正在启动 Loom：$url" -ForegroundColor Cyan
Write-Host '保持此窗口打开即可使用；按 Ctrl+C 或关闭窗口停止服务。' -ForegroundColor DarkGray
& node --import tsx apps/desktop/server/server.ts
exit $LASTEXITCODE

param(
  [Parameter(Mandatory = $true, Position = 0)]
  [string]$FilePath
)

$ErrorActionPreference = 'Stop'

function Find-SignTool {
  if (-not [string]::IsNullOrWhiteSpace($env:LOOM_SIGNTOOL_PATH) -and (Test-Path -LiteralPath $env:LOOM_SIGNTOOL_PATH)) {
    return $env:LOOM_SIGNTOOL_PATH
  }
  $cmd = Get-Command signtool.exe -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }

  $binRoot = 'C:\Program Files (x86)\Windows Kits\10\bin'
  if (Test-Path -LiteralPath $binRoot) {
    $kits = Get-ChildItem -LiteralPath $binRoot -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending
    foreach ($kit in $kits) {
      $candidate = Join-Path $kit.FullName 'x64\signtool.exe'
      if (Test-Path -LiteralPath $candidate) { return $candidate }
      $candidateX86 = Join-Path $kit.FullName 'x86\signtool.exe'
      if (Test-Path -LiteralPath $candidateX86) { return $candidateX86 }
    }
  }
  foreach ($candidate in @(
    'C:\Program Files (x86)\Microsoft SDKs\ClickOnce\SignTool\signtool.exe',
    'C:\Program Files\Microsoft SDKs\ClickOnce\SignTool\signtool.exe'
  )) {
    if (Test-Path -LiteralPath $candidate) { return $candidate }
  }
  throw 'signtool.exe not found. Set LOOM_SIGNTOOL_PATH or install Windows SDK.'
}

$certFile = $env:LOOM_WINDOWS_CERT_FILE
$certPassword = $env:LOOM_WINDOWS_CERT_PASSWORD
$thumbprint = $env:LOOM_WINDOWS_CERT_THUMBPRINT
$hasFile = -not [string]::IsNullOrWhiteSpace($certFile)
$hasThumbprint = -not [string]::IsNullOrWhiteSpace($thumbprint)

if (-not $hasFile -and -not $hasThumbprint) {
  Write-Host "[sign] skip signing (no certificate configured): $FilePath"
  exit 0
}
if ($hasFile -and -not (Test-Path -LiteralPath $certFile)) {
  throw "Certificate file not found: $certFile"
}

$signtool = Find-SignTool
$signArgs = @('sign')
if ($hasThumbprint) {
  $signArgs += @('/sha1', $thumbprint)
} else {
  $signArgs += @('/f', $certFile)
  if (-not [string]::IsNullOrWhiteSpace($certPassword)) {
    $signArgs += @('/p', $certPassword)
  }
}
$signArgs += @('/fd', 'sha256')
if ($env:LOOM_WINDOWS_NO_TIMESTAMP -ne '1') {
  $timestamp = if (-not [string]::IsNullOrWhiteSpace($env:LOOM_WINDOWS_TIMESTAMP_URL)) {
    $env:LOOM_WINDOWS_TIMESTAMP_URL
  } else {
    'http://timestamp.digicert.com'
  }
  $signArgs += @('/tr', $timestamp, '/td', 'sha256')
}
$signArgs += $FilePath

Write-Host "[sign] signing $FilePath"
& $signtool @signArgs
if ($LASTEXITCODE -ne 0) {
  throw "signtool failed with exit code $LASTEXITCODE"
}

param(
  [switch]$NoBundle,
  [switch]$RequireSigned,
  [switch]$SkipUpdaterArtifacts
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$desktopDir = Join-Path $repoRoot 'apps\desktop'
$tauriDir = Join-Path $desktopDir 'src-tauri'

$tempFiles = New-Object System.Collections.Generic.List[string]
$tempCert = $null

function Remove-TempArtifacts {
  foreach ($file in $script:tempFiles) {
    if (Test-Path -LiteralPath $file) {
      Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
    }
  }
  if ($script:tempCert -and (Test-Path -LiteralPath $script:tempCert)) {
    Remove-Item -LiteralPath $script:tempCert -Force -ErrorAction SilentlyContinue
  }
}

try {
  $certFile = $env:LOOM_WINDOWS_CERT_FILE
  $certBase64 = $env:LOOM_WINDOWS_CERT_BASE64
  $thumbprint = $env:LOOM_WINDOWS_CERT_THUMBPRINT
  if ([string]::IsNullOrWhiteSpace($certFile) -and -not [string]::IsNullOrWhiteSpace($certBase64)) {
    $certFile = Join-Path $env:TEMP ("loom-signing-" + [guid]::NewGuid().ToString('N') + ".pfx")
    [IO.File]::WriteAllBytes($certFile, [Convert]::FromBase64String($certBase64))
    $tempCert = $certFile
    $env:LOOM_WINDOWS_CERT_FILE = $certFile
  }
  $signingConfigured = (-not [string]::IsNullOrWhiteSpace($certFile)) -or (-not [string]::IsNullOrWhiteSpace($thumbprint))
  $hasUpdaterKey = -not [string]::IsNullOrWhiteSpace($env:TAURI_SIGNING_PRIVATE_KEY)
  $hasUpdaterEndpoint = (-not [string]::IsNullOrWhiteSpace($env:LOOM_UPDATER_PUBKEY)) -and (-not [string]::IsNullOrWhiteSpace($env:LOOM_UPDATER_ENDPOINT))

  if ($RequireSigned) {
    if (-not $signingConfigured) {
      throw 'RequireSigned: LOOM_WINDOWS_CERT_FILE (or LOOM_WINDOWS_CERT_BASE64 / LOOM_WINDOWS_CERT_THUMBPRINT) is required.'
    }
    if (-not $hasUpdaterKey) {
      throw 'RequireSigned: TAURI_SIGNING_PRIVATE_KEY is required for updater artifacts.'
    }
    if (-not $hasUpdaterEndpoint) {
      throw 'RequireSigned: LOOM_UPDATER_PUBKEY and LOOM_UPDATER_ENDPOINT are required.'
    }
  }

  Push-Location $desktopDir
  try {
    $tauriCli = Join-Path $repoRoot 'node_modules\@tauri-apps\cli\tauri.js'
    if (-not (Test-Path -LiteralPath $tauriCli)) {
      $tauriCli = Join-Path $desktopDir 'node_modules\@tauri-apps\cli\tauri.js'
    }
    $tauriArgs = @()
    if ($NoBundle) {
      $tauriArgs += '--no-bundle'
    } elseif ($env:OS -eq 'Windows_NT') {
      # Windows 默认仅生成 NSIS 安装包，避免额外依赖 MSI/WiX 工具链。
      $tauriArgs += '--bundles'
      $tauriArgs += 'nsis'
    }

    $needUpdaterArtifacts = $hasUpdaterKey -and -not $SkipUpdaterArtifacts
    if ($needUpdaterArtifacts -and -not $hasUpdaterEndpoint) {
      Write-Warning 'TAURI_SIGNING_PRIVATE_KEY is set but LOOM_UPDATER_PUBKEY / LOOM_UPDATER_ENDPOINT is missing; the built app will keep auto-update disabled.'
    }
    if (-not $hasUpdaterKey) {
      Write-Host 'No TAURI_SIGNING_PRIVATE_KEY provided: updater artifacts disabled.'
    }
    if ($signingConfigured) {
      Write-Host 'Windows Authenticode signing enabled via scripts/sign-windows.ps1.'
    } else {
      Write-Host 'No Windows signing certificate provided: building unsigned installer.'
    }

    if ($needUpdaterArtifacts -or $signingConfigured) {
      $override = @{ bundle = @{} }
      if ($needUpdaterArtifacts) {
        $override.bundle.createUpdaterArtifacts = $true
      }
      if ($signingConfigured) {
        $signScript = Join-Path $repoRoot 'scripts\sign-windows.ps1'
        $override.bundle.windows = @{
          nsis = @{
            installMode = 'currentUser'
            languages = @('SimpChinese', 'English')
          }
          signCommand = @{
            cmd = 'powershell.exe'
            args = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $signScript, '%1')
          }
        }
      }
      if ($hasUpdaterEndpoint) {
        # 覆盖配置中的占位公钥/更新源，避免启用 updater artifacts 时校验失败。
        $override.plugins = @{
          updater = @{
            pubkey = $env:LOOM_UPDATER_PUBKEY.Trim()
            endpoints = @($env:LOOM_UPDATER_ENDPOINT.Trim())
          }
        }
      }
      $overridePath = Join-Path $tauriDir '.tauri.release.generated.json'
      $override | ConvertTo-Json -Depth 10 | Set-Content -Path $overridePath -Encoding utf8
      $tempFiles.Add($overridePath)
      $tauriArgs += '--config'
      $tauriArgs += $overridePath
    }

    $previousErrorAction = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    if (Test-Path -LiteralPath $tauriCli) {
      # 直接用 node 调用 Tauri CLI，避免 npx.cmd 转发 --bundles 等参数时被截断。
      & node $tauriCli build @tauriArgs 2>&1 | ForEach-Object { Write-Host $_ }
    } else {
      & npx.cmd tauri build @tauriArgs 2>&1 | ForEach-Object { Write-Host $_ }
    }
    $tauriExit = $LASTEXITCODE
    $ErrorActionPreference = $previousErrorAction
    if ($tauriExit -ne 0) {
      throw "tauri build failed with exit code $tauriExit"
    }
  } finally {
    Pop-Location
  }

  if ($signingConfigured) {
    if ($NoBundle) {
      $exe = Join-Path $tauriDir 'target\release\loom-desktop.exe'
      if (Test-Path -LiteralPath $exe) {
        $sig = Get-AuthenticodeSignature -FilePath $exe
        Write-Host "Signature status ($exe): $($sig.Status)"
        if ($RequireSigned -and $sig.Status -eq 'NotSigned') {
          throw 'RequireSigned: built executable is not signed.'
        }
      }
    } else {
      # Tauri 在打包阶段对临时副本签名后直接写入安装包，target/release 下的原始 exe 不保留签名，
      # 因此这里校验最终安装包（CI 使用受信任证书时应为 Valid）。
      $bundleDir = Join-Path $tauriDir 'target\release\bundle\nsis'
      $installers = @()
      if (Test-Path -LiteralPath $bundleDir) {
        $installers = @(Get-ChildItem -LiteralPath $bundleDir -Filter '*.exe')
      }
      if ($installers.Count -eq 0) {
        if ($RequireSigned) {
          throw 'RequireSigned: installer was not produced.'
        }
      }
      foreach ($installer in $installers) {
        $sig = Get-AuthenticodeSignature -FilePath $installer.FullName
        Write-Host "Signature status ($($installer.Name)): $($sig.Status) signer=$($sig.SignerCertificate.Subject)"
        if ($RequireSigned -and $sig.Status -ne 'Valid') {
          throw "RequireSigned: installer signature is not valid ($($installer.Name): $($sig.Status))."
        }
      }
      if ($needUpdaterArtifacts -and -not $SkipUpdaterArtifacts) {
        $sigFiles = @()
        if (Test-Path -LiteralPath $bundleDir) {
          $sigFiles = @(Get-ChildItem -LiteralPath $bundleDir -Filter '*.sig')
        }
        if ($sigFiles.Count -eq 0) {
          throw 'Updater artifacts were enabled but no .sig files were generated.'
        }
        Write-Host "Updater artifacts: $($sigFiles.Name -join ', ')"
      }
    }
  }
} finally {
  Remove-TempArtifacts
}

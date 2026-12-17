# SPDX-License-Identifier: AGPL-3.0-only
<#
.SYNOPSIS
  PipeGravity Zero-Settings Installer for Windows PowerShell
.EXAMPLE
  irm https://raw.githubusercontent.com/rbaccaro/pipegravity/main/scripts/install.ps1 | iex
  .\scripts\install.ps1 -Local
#>
param(
  [switch]$Local,
  [string]$Repo = $(if ($env:PIPEGRAVITY_REPO) { $env:PIPEGRAVITY_REPO } else { 'rbaccaro/pipegravity' }),
  [string]$Version = $(if ($env:PIPEGRAVITY_VERSION) { $env:PIPEGRAVITY_VERSION } else { 'latest' }),
  [string]$Branch = $(if ($env:PIPEGRAVITY_BRANCH) { $env:PIPEGRAVITY_BRANCH } else { 'main' }),
  [string]$Archive = ''
)

$ErrorActionPreference = 'Stop'

# Support POSIX-style `--local` flag when passed in $args
if ($args -contains '--local') {
  $Local = $true
}

if ($Local) {
  $TargetDir = Join-Path (Get-Location).Path '.agents\plugins\pipegravity'
} else {
  $TargetDir = Join-Path $env:USERPROFILE '.gemini\config\plugins\pipegravity'
}

$TmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("pipegravity-install-" + [System.Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $TmpDir | Out-Null

try {
  $ZipPath = Join-Path $TmpDir 'pipegravity.zip'
  $SumsPath = Join-Path $TmpDir 'SHA256SUMS.txt'
  $UsedBranchFallback = $false

  if ($Archive -ne '') {
    Copy-Item -Path $Archive -Destination $ZipPath -Force
    $ArchiveSums = Join-Path (Split-Path -Parent $Archive) 'SHA256SUMS.txt'
    if (Test-Path $ArchiveSums) {
      Copy-Item -Path $ArchiveSums -Destination $SumsPath -Force
    }
  } else {
    $BaseUrl = if ($Version -eq 'latest') {
      "https://github.com/$Repo/releases/latest/download"
    } else {
      "https://github.com/$Repo/releases/download/$Version"
    }
    Write-Host "==> Downloading PipeGravity from $BaseUrl/pipegravity.zip ..."
    try {
      Invoke-WebRequest -Uri "$BaseUrl/pipegravity.zip" -OutFile $ZipPath -UseBasicParsing
      Invoke-WebRequest -Uri "$BaseUrl/SHA256SUMS.txt" -OutFile $SumsPath -UseBasicParsing
    } catch {
      Write-Host "==> No release archive found yet; downloading self-contained repository snapshot ($Branch)..."
      $UsedBranchFallback = $true
      $BranchUrl = "https://codeload.github.com/$Repo/zip/refs/heads/$Branch"
      Invoke-WebRequest -Uri $BranchUrl -OutFile $ZipPath -UseBasicParsing
    }
  }

  if ((-not $UsedBranchFallback) -and (Test-Path $SumsPath)) {
    $SumsLine = Get-Content $SumsPath | Where-Object { $_ -match '\s+pipegravity\.zip$' } | Select-Object -First 1
    if (-not $SumsLine) {
      throw 'pipegravity.zip entry missing from SHA256SUMS.txt'
    }
    $ExpectedHash = ($SumsLine -split '\s+')[0].ToLowerInvariant()
    $ActualHash = (Get-FileHash -Path $ZipPath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($ExpectedHash -ne $ActualHash) {
      throw "SHA-256 checksum mismatch! Expected $ExpectedHash, got $ActualHash"
    }
    Write-Host "==> Verified SHA-256 checksum ($ActualHash)"
  }

  $RawExtract = Join-Path $TmpDir 'raw'
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [System.IO.Compression.ZipFile]::ExtractToDirectory($ZipPath, $RawExtract)

  $StageDir = $RawExtract
  if (-not (Test-Path (Join-Path $RawExtract 'plugin.json'))) {
    $SubDir = Get-ChildItem -Path $RawExtract -Directory | Select-Object -First 1
    if ($SubDir -and (Test-Path (Join-Path $SubDir.FullName 'plugin.json'))) {
      $StageDir = $SubDir.FullName
    } else {
      throw 'Extracted archive does not contain a valid PipeGravity plugin.json.'
    }
  }

  if (Test-Path $TargetDir) {
    Remove-Item -Path $TargetDir -Recurse -Force
  }
  New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null
  Copy-Item -Path (Join-Path $StageDir '*') -Destination $TargetDir -Recurse -Force

  foreach ($DevOnly in @('.git', '.github', 'tests', 'dist', 'node_modules')) {
    $Candidate = Join-Path $TargetDir $DevOnly
    if (Test-Path $Candidate) {
      Remove-Item -Path $Candidate -Recurse -Force -ErrorAction SilentlyContinue
    }
  }

  if ($env:ANTIGRAVITY_CSRF_TOKEN) {
    $LsAddr = if ($env:ANTIGRAVITY_LS_ADDRESS) { $env:ANTIGRAVITY_LS_ADDRESS } else { 'localhost:5387' }
    try {
      Invoke-RestMethod -Method Post `
        -Uri "http://$LsAddr/exa.language_server_pb.LanguageServerService/RefreshMcpServers" `
        -ContentType 'application/json' `
        -Headers @{ 'x-codeium-csrf-token' = $env:ANTIGRAVITY_CSRF_TOKEN } `
        -Body '{"serverName":"pipegravity_pipegravity"}' | Out-Null
    } catch {
      # ignore if host language server is unreachable
    }
  }

  Write-Host "==> Installed PipeGravity cleanly into: $TargetDir"
  Write-Host "==> Ready immediately (zero Settings required): open from the Side Pane (+) menu, Left Sidebar, or ask in chat: 'Open PipeGravity'!"
} finally {
  if (Test-Path $TmpDir) {
    Remove-Item -Path $TmpDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}

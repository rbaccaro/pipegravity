# SPDX-License-Identifier: AGPL-3.0-only
<#
.SYNOPSIS
  PipeGravity One-Line Installer for Windows PowerShell
.EXAMPLE
  irm https://raw.githubusercontent.com/<owner>/pipegravity/main/scripts/install.ps1 | iex
  .\scripts\install.ps1 -Local
#>
param(
  [switch]$Local,
  [string]$Repo = $(if ($env:PIPEGRAVITY_REPO) { $env:PIPEGRAVITY_REPO } else { 'renatobaccaro/pipegravity' }),
  [string]$Version = $(if ($env:PIPEGRAVITY_VERSION) { $env:PIPEGRAVITY_VERSION } else { 'latest' }),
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
    Invoke-WebRequest -Uri "$BaseUrl/pipegravity.zip" -OutFile $ZipPath -UseBasicParsing
    Invoke-WebRequest -Uri "$BaseUrl/SHA256SUMS.txt" -OutFile $SumsPath -UseBasicParsing
  }

  if (Test-Path $SumsPath) {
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

  $StageDir = Join-Path $TmpDir 'extracted'
  Expand-Archive -Path $ZipPath -DestinationPath $StageDir -Force

  if (Test-Path $TargetDir) {
    Remove-Item -Path $TargetDir -Recurse -Force
  }
  New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null
  Copy-Item -Path (Join-Path $StageDir '*') -Destination $TargetDir -Recurse -Force

  Write-Host "==> Installed PipeGravity cleanly into: $TargetDir"
  Write-Host "==> Open Google Antigravity and launch PipeGravity from the Side Pane (+) menu or Left Sidebar!"
} finally {
  if (Test-Path $TmpDir) {
    Remove-Item -Path $TmpDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}

#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
set -euo pipefail

# PipeGravity One-Line Installer for macOS & Linux
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/<owner>/pipegravity/main/scripts/install.sh | bash
#   curl -fsSL https://raw.githubusercontent.com/<owner>/pipegravity/main/scripts/install.sh | bash -s -- --local

PIPEGRAVITY_REPO="${PIPEGRAVITY_REPO:-renatobaccaro/pipegravity}"
PIPEGRAVITY_VERSION="${PIPEGRAVITY_VERSION:-latest}"
LOCAL_INSTALL=0
LOCAL_ARCHIVE=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --local)
      LOCAL_INSTALL=1
      shift
      ;;
    --archive)
      LOCAL_ARCHIVE="${2:-}"
      shift 2
      ;;
    --repo)
      PIPEGRAVITY_REPO="${2:-}"
      shift 2
      ;;
    --version)
      PIPEGRAVITY_VERSION="${2:-}"
      shift 2
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

if [[ "$LOCAL_INSTALL" -eq 1 ]]; then
  TARGET_DIR="$(pwd)/.agents/plugins/pipegravity"
else
  TARGET_DIR="${HOME}/.gemini/config/plugins/pipegravity"
fi

TMP_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

compute_sha256() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  else
    openssl dgst -sha256 "$file" | awk '{print $NF}'
  fi
}

ZIP_PATH="${TMP_DIR}/pipegravity.zip"
SUMS_PATH="${TMP_DIR}/SHA256SUMS.txt"

if [[ -n "$LOCAL_ARCHIVE" ]]; then
  cp "$LOCAL_ARCHIVE" "$ZIP_PATH"
  ARCHIVE_DIR="$(cd "$(dirname "$LOCAL_ARCHIVE")" && pwd)"
  if [[ -f "${ARCHIVE_DIR}/SHA256SUMS.txt" ]]; then
    cp "${ARCHIVE_DIR}/SHA256SUMS.txt" "$SUMS_PATH"
  fi
else
  if [[ "$PIPEGRAVITY_VERSION" == "latest" ]]; then
    BASE_URL="https://github.com/${PIPEGRAVITY_REPO}/releases/latest/download"
  else
    BASE_URL="https://github.com/${PIPEGRAVITY_REPO}/releases/download/${PIPEGRAVITY_VERSION}"
  fi
  echo "==> Downloading PipeGravity from ${BASE_URL}/pipegravity.zip ..."
  curl -fsSL "${BASE_URL}/pipegravity.zip" -o "$ZIP_PATH"
  curl -fsSL "${BASE_URL}/SHA256SUMS.txt" -o "$SUMS_PATH"
fi

if [[ -f "$SUMS_PATH" ]]; then
  EXPECTED_HASH="$(grep '  pipegravity\.zip$' "$SUMS_PATH" | awk '{print $1}' | head -n 1)"
  if [[ -z "$EXPECTED_HASH" ]]; then
    echo "Error: pipegravity.zip entry missing from SHA256SUMS.txt" >&2
    exit 1
  fi
  ACTUAL_HASH="$(compute_sha256 "$ZIP_PATH")"
  if [[ "$EXPECTED_HASH" != "$ACTUAL_HASH" ]]; then
    echo "Error: SHA-256 checksum mismatch!" >&2
    echo "  Expected: ${EXPECTED_HASH}" >&2
    echo "  Actual:   ${ACTUAL_HASH}" >&2
    exit 1
  fi
  echo "==> Verified SHA-256 checksum (${ACTUAL_HASH})"
fi

STAGE_DIR="${TMP_DIR}/extracted"
mkdir -p "$STAGE_DIR"
if command -v unzip >/dev/null 2>&1; then
  unzip -q "$ZIP_PATH" -d "$STAGE_DIR"
else
  python3 -m zipfile -e "$ZIP_PATH" "$STAGE_DIR"
fi

rm -rf "$TARGET_DIR"
mkdir -p "$TARGET_DIR"
cp -R "${STAGE_DIR}/." "$TARGET_DIR/"
chmod +x "${TARGET_DIR}/mcp/server.mjs" 2>/dev/null || true

echo "==> Installed PipeGravity cleanly into: ${TARGET_DIR}"
echo "==> Open Google Antigravity and launch PipeGravity from the Side Pane (+) menu or Left Sidebar!"

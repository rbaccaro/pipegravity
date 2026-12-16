#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
set -euo pipefail

# PipeGravity Zero-Settings Installer for macOS & Linux
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/rbaccaro/pipegravity/main/scripts/install.sh | bash
#   curl -fsSL https://raw.githubusercontent.com/rbaccaro/pipegravity/main/scripts/install.sh | bash -s -- --local

PIPEGRAVITY_REPO="${PIPEGRAVITY_REPO:-rbaccaro/pipegravity}"
PIPEGRAVITY_VERSION="${PIPEGRAVITY_VERSION:-latest}"
PIPEGRAVITY_BRANCH="${PIPEGRAVITY_BRANCH:-main}"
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
    --branch)
      PIPEGRAVITY_BRANCH="${2:-}"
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

extract_zip_to() {
  local zip_file="$1"
  local dest_dir="$2"
  mkdir -p "$dest_dir"
  if command -v unzip >/dev/null 2>&1; then
    unzip -q "$zip_file" -d "$dest_dir"
  else
    python3 -m zipfile -e "$zip_file" "$dest_dir"
  fi
}

STAGE_DIR="${TMP_DIR}/extracted"
ZIP_PATH="${TMP_DIR}/pipegravity.zip"
SUMS_PATH="${TMP_DIR}/SHA256SUMS.txt"
USED_BRANCH_FALLBACK=0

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
  if curl -fsSL "${BASE_URL}/pipegravity.zip" -o "$ZIP_PATH" 2>/dev/null && \
     curl -fsSL "${BASE_URL}/SHA256SUMS.txt" -o "$SUMS_PATH" 2>/dev/null; then
    :
  else
    echo "==> No release archive found yet; downloading self-contained repository snapshot (${PIPEGRAVITY_BRANCH})..."
    USED_BRANCH_FALLBACK=1
    BRANCH_ZIP_URL="https://codeload.github.com/${PIPEGRAVITY_REPO}/zip/refs/heads/${PIPEGRAVITY_BRANCH}"
    curl -fsSL "$BRANCH_ZIP_URL" -o "$ZIP_PATH"
  fi
fi

if [[ "$USED_BRANCH_FALLBACK" -eq 0 && -f "$SUMS_PATH" ]]; then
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

RAW_EXTRACT="${TMP_DIR}/raw"
extract_zip_to "$ZIP_PATH" "$RAW_EXTRACT"

# Unwrap top-level folder when extracted from a GitHub branch archive (`pipegravity-main/`)
if [[ -f "${RAW_EXTRACT}/plugin.json" ]]; then
  STAGE_DIR="$RAW_EXTRACT"
else
  SUBDIR="$(find "$RAW_EXTRACT" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
  if [[ -n "$SUBDIR" && -f "${SUBDIR}/plugin.json" ]]; then
    STAGE_DIR="$SUBDIR"
  else
    echo "Error: Extracted archive does not contain a valid PipeGravity plugin.json." >&2
    exit 1
  fi
fi

rm -rf "$TARGET_DIR"
mkdir -p "$TARGET_DIR"
cp -R "${STAGE_DIR}/." "$TARGET_DIR/"
# Keep installed directory lean if installed from branch archive
rm -rf "${TARGET_DIR}/.git" "${TARGET_DIR}/.github" "${TARGET_DIR}/tests" "${TARGET_DIR}/dist" "${TARGET_DIR}/node_modules" 2>/dev/null || true
chmod +x "${TARGET_DIR}/mcp/server.mjs" 2>/dev/null || true

# If executed from inside an Antigravity agent session, hot-refresh the MCP server automatically
if [[ -n "${ANTIGRAVITY_CSRF_TOKEN:-}" ]]; then
  LS_ADDR="${ANTIGRAVITY_LS_ADDRESS:-localhost:5387}"
  curl -sf -X POST \
    -H "Content-Type: application/json" \
    -H "x-codeium-csrf-token: ${ANTIGRAVITY_CSRF_TOKEN}" \
    -d '{"serverName":"pipegravity_pipegravity"}' \
    "http://${LS_ADDR}/exa.language_server_pb.LanguageServerService/RefreshMcpServers" >/dev/null 2>&1 || true
fi

echo "==> Installed PipeGravity cleanly into: ${TARGET_DIR}"
echo "==> Ready immediately (zero Settings required): open from the Side Pane (+) menu, Left Sidebar, or ask in chat: 'Open PipeGravity'!"

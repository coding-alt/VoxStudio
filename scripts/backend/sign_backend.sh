#!/usr/bin/env bash
# Sign the nested Python runtime inside VoxStudio.app.
#
# Usage:
#   APPLE_SIGNING_IDENTITY="Developer ID Application: ..." \
#     scripts/backend/sign_backend.sh "src-tauri/target/release/bundle/macos/VoxStudio.app"
#
# Without an identity the script uses ad-hoc signing ("-"), which is enough for
# local use but not for distribution/Gatekeeper.
set -euo pipefail

APP="${1:?用法: sign_backend.sh /path/to/VoxStudio.app}"
IDENTITY="${APPLE_SIGNING_IDENTITY:--}"
BACKEND="$APP/Contents/Resources/backend"

if [ ! -d "$BACKEND" ]; then
  echo "找不到 ${BACKEND}，请先执行 npm run backend:build 并打包"
  exit 1
fi

echo "▸ 签名 backend 内的 Mach-O（identity=${IDENTITY}）"
# Sign innermost files first; --deep would work but Apple recommends explicit.
find "$BACKEND" -type f \( -name "*.so" -o -name "*.dylib" -o -perm -111 \) -print0 |
  while IFS= read -r -d '' f; do
    codesign --force --sign "$IDENTITY" --timestamp=none "$f" >/dev/null 2>&1 || {
      echo "签名失败: $f"; exit 1;
    }
  done

echo "▸ 重新签名 App 本体"
codesign --force --deep --options runtime --sign "$IDENTITY" "$APP"

echo "▸ 校验"
codesign --verify --deep --strict --verbose=2 "$APP"
echo "完成。如需公证：xcrun notarytool submit <dmg> --keychain-profile <profile> --wait"

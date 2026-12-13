#!/usr/bin/env bash
# Build the relocatable Python runtime that ships inside VoxStudio.app.
#
# Output (gitignored):
#   src-tauri/backend/
#     runtime/            CPython 3.12.11 (standalone, relocatable)
#     site-packages/      voxcpmane2 (ANE) + mlx-audio (MLX) and dependencies
#     bin/model_fetch.py
#     bin/mlx_server.py
#     model-spec.json
#     backend-manifest.json
#
# Requirements on the build machine: uv, unzip, rsync.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
OUT="$ROOT/src-tauri/backend"
BUILD="$ROOT/.build/backend"
PY_VERSION="${VOX_PYTHON_VERSION:-3.12.11}"
ANE_PKG="${VOX_ANE_PKG:-voxcpmane2==0.1.2}"
WETEXT_PKG="${VOX_WETEXT_PKG:-wetext==0.1.7}"
MLX_PKG="${VOX_MLX_PKG:-mlx-audio==0.6.10}"
MLX_CORE="${VOX_MLX_CORE:-mlx==0.32.4 mlx-metal==0.32.4}"

say() { printf "\033[1;34m▸ %s\033[0m\n" "$*"; }

command -v uv >/dev/null 2>&1 || { echo "需要 uv（brew install uv）"; exit 1; }

say "准备 Python $PY_VERSION"
uv python install "$PY_VERSION" >/dev/null
PY_BIN="$(uv python find "$PY_VERSION")"
BASE_PY_ROOT="$(cd "$(dirname "$PY_BIN")/.." && pwd)"

say "创建构建 venv"
rm -rf "$BUILD"
mkdir -p "$BUILD"
uv venv --python "$PY_BIN" "$BUILD/venv" >/dev/null

say "安装后端与 MLX 依赖（首次会下载较多 wheel）"
# 先装 MLX；mlx-audio 对 numpy/transformers 的约束较新。
uv pip install --python "$BUILD/venv/bin/python" \
  $MLX_CORE $MLX_PKG "$ANE_PKG" "$WETEXT_PKG" \
  >/dev/null

say "复制可搬迁 Python 运行时"
rm -rf "$OUT"
mkdir -p "$OUT/runtime" "$OUT/bin"
rsync -a "$BASE_PY_ROOT/" "$OUT/runtime/"

say "复制 site-packages"
rm -rf "$OUT/runtime/lib/python3.12/site-packages"
mkdir -p "$OUT/runtime/lib/python3.12/site-packages"
rsync -a "$BUILD/venv/lib/python3.12/site-packages/" \
  "$OUT/runtime/lib/python3.12/site-packages/"

say "清理不需要的文件"
SP="$OUT/runtime/lib/python3.12/site-packages"
rm -rf "$SP/pip" "$SP/pip-"* "$SP/setuptools" "$SP/setuptools-"* \
       "$SP/wheel" "$SP/wheel-"* "$SP/_virtualenv.py" "$SP/_virtualenv.pth"
find "$SP" -type d -name "__pycache__" -prune -exec rm -rf {} + 2>/dev/null || true
find "$SP" -type d \( -name "tests" -o -name "test" \) -prune -exec rm -rf {} + 2>/dev/null || true
find "$SP" -name "*.pyc" -delete 2>/dev/null || true
find "$OUT/runtime" -type d -name "__pycache__" -prune -exec rm -rf {} + 2>/dev/null || true

say "复制启动脚本与模型规格"
cp "$ROOT/scripts/backend/model_fetch.py" "$OUT/bin/model_fetch.py"
cp "$ROOT/scripts/backend/mlx_server.py" "$OUT/bin/mlx_server.py"
cp "$ROOT/scripts/backend/voxcpm_stream.py" "$OUT/bin/voxcpm_stream.py"
cp "$ROOT/scripts/backend/ane_server.py" "$OUT/bin/ane_server.py"
cp "$ROOT/scripts/backend/model-spec.json" "$OUT/model-spec.json"
chmod +x "$OUT/bin/model_fetch.py" "$OUT/bin/mlx_server.py" "$OUT/bin/ane_server.py"

say "下载并内置 tokenizer（openbmb/VoxCPM2，Apache-2.0）"
export HF_ENDPOINT="${HF_ENDPOINT:-https://hf-mirror.com}"
TOK="$OUT/tokenizers/openbmb-VoxCPM2"
mkdir -p "$TOK"
"$OUT/runtime/bin/python3.12" - "$TOK" <<'PY'
import os, sys
from huggingface_hub import snapshot_download
target = sys.argv[1]
snapshot_download(
    repo_id="openbmb/VoxCPM2",
    allow_patterns=["tokenizer.json", "tokenizer_config.json", "special_tokens_map.json"],
    local_dir=target,
)
print("tokenizer ok:", target)
PY
rm -rf "$TOK/.cache"

say "写入版本清单"
"$OUT/runtime/bin/python3.12" - <<'PY' > "$OUT/backend-manifest.json"
import importlib.metadata as m
import json, platform, sys, time

def v(name):
    try:
        return m.version(name)
    except Exception:
        return None

print(json.dumps({
    "schemaVersion": 1,
    "python": sys.version.split()[0],
    "platform": platform.platform(),
    "machine": platform.machine(),
    "builtAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    "packages": {
        "voxcpmane2": v("voxcpmane2"),
        "coremltools": v("coremltools"),
        "mlx": v("mlx"),
        "mlx-metal": v("mlx-metal"),
        "mlx-audio": v("mlx-audio"),
        "huggingface-hub": v("huggingface_hub"),
        "numpy": v("numpy"),
        "fastapi": v("fastapi"),
        "uvicorn": v("uvicorn"),
    },
}, indent=2))
PY

say "冒烟测试"
"$OUT/runtime/bin/python3.12" - <<'PY'
import voxcpmane, mlx_audio, mlx.core, numpy, fastapi, uvicorn, coremltools
print("  ANE runtime ok:", voxcpmane.__file__)
print("  MLX runtime ok:", mlx_audio.__file__)
print("  MLX device:", mlx.core.default_device())
PY

DUP="$(du -sh "$OUT" | awk '{print $1}')"
say "完成：${OUT}（${DUP}）"

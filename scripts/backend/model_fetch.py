#!/usr/bin/env python3
"""Model downloader for VoxStudio.

Thin wrapper around the same ``huggingface_hub.snapshot_download`` call that
the original VoxCPM backend uses.  We intentionally do not re-implement
concurrency, resume, LFS or retries here: the library already does all of it.

The parent process (Rust) polls the target directory to render progress; this
script only prints one JSON object on success/failure on stdout.

Usage:
  model_fetch.py --repo-id seba/VoxCPM2ANE-Preview \
                 --revision <sha> --target /path/to/models/VoxCPM2ANE \
                 --endpoint https://hf-mirror.com --max-workers 4
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import traceback


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo-id", required=True)
    parser.add_argument("--revision", default="main")
    parser.add_argument("--target", required=True)
    parser.add_argument("--endpoint", default="https://hf-mirror.com")
    parser.add_argument("--max-workers", type=int, default=4)
    parser.add_argument("--allow-patterns", default=None,
                        help="Comma separated glob list, optional")
    args = parser.parse_args()

    os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
    os.environ.setdefault("HF_HUB_DISABLE_IMPLICIT_TOKEN", "1")
    # Use the plain HTTP path so partial files live in the target directory.
    # hf_xet stages chunks in ~/.cache/huggingface/xet, which makes our
    # directory-size progress display stay at 0% until the very end.
    os.environ["HF_HUB_DISABLE_XET"] = "1"
    os.environ.setdefault("HF_HUB_ENABLE_HF_TRANSFER", "0")
    # Mirror/CDN connections are sometimes slow; the default 10s is tight.
    os.environ.setdefault("HF_HUB_DOWNLOAD_TIMEOUT", "30")
    if args.endpoint:
        os.environ["HF_ENDPOINT"] = args.endpoint

    os.makedirs(args.target, exist_ok=True)

    try:
        from huggingface_hub import snapshot_download

        allow = None
        if args.allow_patterns:
            allow = [p.strip() for p in args.allow_patterns.split(",") if p.strip()]

        path = snapshot_download(
            repo_id=args.repo_id,
            revision=args.revision,
            local_dir=args.target,
            max_workers=max(1, args.max_workers),
            allow_patterns=allow,
        )

        total = 0
        count = 0
        for root, _dirs, files in os.walk(path):
            # Ignore the hub metadata directory used for resume bookkeeping.
            if os.path.basename(root) == ".cache":
                continue
            for name in files:
                try:
                    total += os.path.getsize(os.path.join(root, name))
                    count += 1
                except OSError:
                    pass

        print(json.dumps({
            "ok": True,
            "path": path,
            "fileCount": count,
            "bytes": total,
            "endpoint": args.endpoint,
        }), flush=True)
        return 0
    except Exception as exc:  # noqa: BLE001 - surface a readable error to the UI
        print(json.dumps({
            "ok": False,
            "error": str(exc),
            "errorType": type(exc).__name__,
            "endpoint": args.endpoint,
        }), flush=True)
        traceback.print_exc(file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())

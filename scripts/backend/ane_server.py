#!/usr/bin/env python3
"""Launch the original VoxCPM2 ANE server with a bundled tokenizer.

`voxcpmane2` loads its tokenizer from the HuggingFace repo
``openbmb/VoxCPM2`` at startup.  That is undesirable for an offline desktop
app, so we ship the tokenizer (Apache-2.0, ~3.7 MB) under
``backend/tokenizers/openbmb-VoxCPM2`` and load it from disk.

Nothing else about the upstream server is changed.
"""
from __future__ import annotations

import os
import sys
import threading
import time
from pathlib import Path
from typing import Optional


def _watch_parent() -> None:
    """Exit if the desktop app disappears (covers crash / SIGKILL)."""
    if os.environ.get("VOXSTUDIO_DISABLE_WATCHDOG") == "1":
        return
    parent = os.getppid()

    def run() -> None:
        while True:
            if os.getppid() != parent:
                os._exit(0)
            time.sleep(2)

    threading.Thread(target=run, daemon=True, name="parent-watchdog").start()


def _tokenizer_file() -> Path:
    env = os.environ.get("VOXSTUDIO_TOKENIZER_DIR")
    base = Path(env) if env else Path(__file__).resolve().parent.parent / "tokenizers" / "openbmb-VoxCPM2"
    return base / "tokenizer.json"


def preload_tokenizer(self, hf_model_id: Optional[str] = None) -> None:  # noqa: ANN001
    from tokenizers import Tokenizer

    path = _tokenizer_file()
    if not path.is_file():
        raise RuntimeError(f"缺少内置 tokenizer：{path}")
    self._tokenizer = Tokenizer.from_file(str(path))
    self._unk_token_id = self._tokenizer.token_to_id("<unk>")
    self._multichar_chinese_tokens = {
        token
        for token in self._tokenizer.get_vocab().keys()
        if len(token) >= 2 and all("\u4e00" <= c <= "\u9fff" for c in token)
    }


def main() -> None:
    from voxcpmane.generator import VoxCPM2Generator

    VoxCPM2Generator.preload_tokenizer = preload_tokenizer
    _watch_parent()

    sys.argv[0] = "voxcpmane2-server"
    from voxcpmane.server import main as server_main

    server_main()


if __name__ == "__main__":
    main()

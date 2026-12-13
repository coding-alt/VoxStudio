#!/usr/bin/env python3
"""VoxCPM2 MLX backend with the VoxStudio HTTP contract.

This is a thin FastAPI adapter around ``mlx-audio``.  It exposes the same
endpoints the desktop app already uses for the CoreML/ANE backend:

  GET    /health
  GET    /voices
  POST   /v1/audio/speech          -> WAV
  POST   /v1/audio/speech/stream    -> raw PCM16 LE chunks
  POST   /v1/audio/speech/playback
  POST   /v1/audio/speech/cancel
  POST   /v1/voices                 -> create a cloned voice
  DELETE /v1/voices/{name}

MLX has no preset voice caches, so ``default`` is zero-shot and every other
voice is a reference WAV stored under ``--voices-dir``.
"""
from __future__ import annotations

import argparse
import asyncio
import io
import json
import os
import re
import shutil
import threading
import time
import uuid
import wave
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Optional
from urllib.parse import unquote

import numpy as np
import soundfile as sf
import uvicorn
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response, StreamingResponse

STATE = {
    "model": None,
    "model_dir": "",
    "voices_dir": "",
    "sample_rate": 48000,
    "processing": False,
    "job_id": None,
    "error": None,
}
MODEL_LOCK = threading.Lock()
CANCEL = threading.Event()
EXECUTOR = ThreadPoolExecutor(max_workers=1, thread_name_prefix="mlx")
DEFAULT_VOICE = "default"
PREVIEW_TEXT = "你好，这是我用这段声音为你朗读的示例。"
MAX_CHUNK_CHARS = 220


def log(msg: str, *args) -> None:
    print(time.strftime("[%H:%M:%S]"), msg % args if args else msg, flush=True)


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


# ─────────────────────────────────────────────────────────────
# Model
# ─────────────────────────────────────────────────────────────

def _load_blocking(model_dir: str) -> None:
    from mlx_audio.tts import load
    import mlx.core as mx

    # Bound the Metal buffer cache: MLX otherwise keeps a large pool around,
    # which can push a 16 GB machine into swap after warmup/cloning.
    mx.set_cache_limit(1024**3)

    log("Loading MLX model from %s", model_dir)
    model = load(model_dir)
    from voxcpm_stream import attach_generate_stream

    attach_generate_stream(model)
    sr = int(getattr(model, "sample_rate", 48000) or 48000)
    STATE["model"] = model
    STATE["sample_rate"] = sr
    mx.clear_cache()
    log("MLX model loaded (sample_rate=%d)", sr)


def _warmup_blocking() -> None:
    model = STATE["model"]
    if model is None:
        return
    try:
        import mlx.core as mx

        t0 = time.perf_counter()
        result = next(model.generate("你好。", inference_timesteps=4, cfg_value=2.0))
        mx.eval(result.audio)
        # First reference encode compiles a lot of kernels (~40 s on M4).
        # Warm it up with a bundled sample so the first clone is fast.
        sample = Path(STATE["model_dir"]) / "test_en.wav"
        if sample.is_file():
            ref = next(model.generate(
                "你好。",
                ref_audio=str(sample),
                ref_text="This is a reference sample.",
                inference_timesteps=4,
                cfg_value=2.0,
            ))
            mx.eval(ref.audio)
        log("Warmup done in %.2fs", time.perf_counter() - t0)
        mx.clear_cache()
    except Exception as exc:  # noqa: BLE001
        log("Warmup skipped: %s", exc)


def _generate_blocking(
    text: str,
    *,
    ref_audio: Optional[str],
    ref_text: Optional[str],
    instruct: Optional[str],
    cfg_value: float,
    inference_timesteps: int,
    seed: Optional[int],
    max_tokens: Optional[int],
) -> np.ndarray:
    import mlx.core as mx

    model = STATE["model"]
    if model is None:
        raise RuntimeError("model not loaded")
    if seed is not None:
        mx.random.seed(int(seed))

    kwargs = {
        "cfg_value": float(cfg_value),
        "inference_timesteps": int(inference_timesteps),
    }
    if instruct:
        kwargs["instruct"] = instruct
    if ref_audio:
        kwargs["ref_audio"] = ref_audio
    if ref_text:
        kwargs["ref_text"] = ref_text
    if max_tokens:
        kwargs["max_tokens"] = int(max_tokens)

    result = next(model.generate(text, **kwargs))
    mx.eval(result.audio)
    arr = np.array(result.audio, dtype=np.float32).reshape(-1)
    mx.clear_cache()
    return np.nan_to_num(arr, nan=0.0, posinf=0.0, neginf=0.0)


async def generate(
    text: str,
    *,
    ref_audio: Optional[str] = None,
    ref_text: Optional[str] = None,
    instruct: Optional[str] = None,
    cfg_value: float = 2.0,
    inference_timesteps: int = 10,
    seed: Optional[int] = None,
    max_tokens: Optional[int] = None,
) -> np.ndarray:
    loop = asyncio.get_running_loop()
    with MODEL_LOCK:
        return await loop.run_in_executor(
            EXECUTOR,
            lambda: _generate_blocking(
                text,
                ref_audio=ref_audio,
                ref_text=ref_text,
                instruct=instruct,
                cfg_value=cfg_value,
                inference_timesteps=inference_timesteps,
                seed=seed,
                max_tokens=max_tokens,
            ),
        )


async def generate_stream(text: str, *, ref_audio=None, ref_text=None, **params):
    """Yield (float32 audio chunk, sample_rate) from one continuous AR pass."""
    import mlx.core as mx

    loop = asyncio.get_running_loop()
    seed = params.pop("seed", None)

    lock_held = [False]

    def make_gen():
        MODEL_LOCK.acquire()
        lock_held[0] = True
        try:
            if seed is not None:
                mx.random.seed(int(seed))
            return STATE["model"].generate_stream(
                text, ref_audio=ref_audio, ref_text=ref_text, **params
            )
        except Exception:
            MODEL_LOCK.release()
            lock_held[0] = False
            raise

    try:
        gen = await loop.run_in_executor(EXECUTOR, make_gen)

        def next_chunk():
            try:
                return next(gen)
            except StopIteration:
                return None

        while True:
            item = await loop.run_in_executor(EXECUTOR, next_chunk)
            if item is None:
                return
            yield item
    finally:
        if lock_held[0]:
            MODEL_LOCK.release()
            lock_held[0] = False


MAX_PROMPT_SECONDS = 8.0
MIN_PROMPT_SECONDS = 3.0


def _continuation_prompt(
    prev_text: str,
    prev_audio_tail: np.ndarray,
    prev_duration: float,
    sample_rate: int,
):
    """Build a continuation prompt from the previous chunk's tail.

    Long text is split into separate AR passes.  Starting the next pass from
    scratch resets the voice/prosody (audible as a timbre change at the seam),
    so pass the tail of the previous chunk together with the matching text.
    The mapping is approximate (characters per second), which is enough for
    acoustic conditioning.
    """
    if (
        prev_duration < 0.6
        or not prev_text.strip()
        or prev_audio_tail.size < int(0.3 * sample_rate)
    ):
        return None, None
    rate = len(prev_text) / prev_duration  # chars per second
    if rate <= 0:
        return None, None
    target_sec = max(MIN_PROMPT_SECONDS, min(MAX_PROMPT_SECONDS, prev_duration * 0.4))
    target_chars = max(8, int(round(target_sec * rate)))
    max_chars = max(8, int(round(MAX_PROMPT_SECONDS * rate)))

    parts = [p for p in split_text(prev_text, 90) if p]
    if not parts:
        return None, None
    suffix: list[str] = []
    count = 0
    for part in reversed(parts):
        suffix.insert(0, part)
        count += len(part)
        if count >= target_chars:
            break
    prompt_text = "".join(suffix).strip()
    if not prompt_text:
        return None, None
    if len(prompt_text) > max_chars:
        prompt_text = prompt_text[-max_chars:]

    prompt_sec = max(1.2, min(MAX_PROMPT_SECONDS, len(prompt_text) / rate, prev_duration))
    n_samples = min(prev_audio_tail.size, int(round(prompt_sec * sample_rate)))
    if n_samples < int(0.3 * sample_rate):
        return None, None
    prompt_audio = np.asarray(prev_audio_tail[-n_samples:], dtype=np.float32)
    return prompt_text, prompt_audio


async def iter_text_audio(
    text: str, *, ref_audio=None, ref_text=None, **params
):
    """Long text is generated in ~220-char chunks.

    VoxCPM2 degrades badly when a single pass is much longer than a few hundred
    characters (output drifts into gibberish).  Each chunk is still a single
    continuous AR pass; later chunks are conditioned on the previous chunk's
    audio tail so the voice and prosody continue across the seam instead of
    restarting.  For the zero-shot voice, the first chunk's audio also anchors
    the default voice for the following chunks.
    """
    chunks = chunk_text(text, MAX_CHUNK_CHARS)
    if not chunks:
        return
    anchor_path: Optional[str] = None
    first_parts: list[np.ndarray] = []
    prev_text = ""
    prev_duration = 0.0
    prev_tail = np.zeros((0,), dtype=np.float32)
    sr_state = int(STATE["sample_rate"])
    log("text chunks=%d chars=%d", len(chunks), len(text))
    try:
        for idx, chunk in enumerate(chunks):
            p = dict(params)
            use_ref = ref_audio
            use_text = ref_text
            prompt_text: Optional[str] = None
            prompt_audio: Optional[np.ndarray] = None
            if idx == 0:
                if ref_audio is None:
                    use_ref, use_text = None, None
            else:
                prompt_text, prompt_audio = _continuation_prompt(
                    prev_text, prev_tail, prev_duration, sr_state
                )
                if prompt_text:
                    p["instruct"] = None
                    log(
                        "continuation prompt: %.2fs / %d chars",
                        len(prompt_audio) / sr_state,
                        len(prompt_text),
                    )
                if ref_audio is None and anchor_path:
                    use_ref, use_text = anchor_path, chunks[0]
                    p["instruct"] = None

            cur_parts: list[np.ndarray] = []
            async for audio, sr in generate_stream(
                chunk,
                ref_audio=use_ref,
                ref_text=use_text,
                prompt_text=prompt_text,
                prompt_audio=prompt_audio,
                **p,
            ):
                if idx == 0 and ref_audio is None:
                    first_parts.append(audio)
                cur_parts.append(audio)
                yield audio, sr

            if cur_parts:
                prev_text = chunk
                prev_duration = sum(len(a) for a in cur_parts) / float(sr_state)
                joined = np.concatenate(cur_parts)
                keep = int((MAX_PROMPT_SECONDS + 2.0) * sr_state)
                prev_tail = np.asarray(joined[-keep:], dtype=np.float32)

            if idx == 0 and ref_audio is None and len(chunks) > 1 and first_parts:
                arr = np.concatenate(first_parts)
                anchor_path = str(
                    voices_dir() / f".chunk-anchor-{uuid.uuid4().hex}.wav"
                )
                sf.write(
                    anchor_path,
                    np.asarray(arr[: int(8 * STATE["sample_rate"])], dtype=np.float32),
                    STATE["sample_rate"],
                    subtype="PCM_16",
                )
    finally:
        if anchor_path:
            try:
                os.remove(anchor_path)
            except OSError:
                pass


# ─────────────────────────────────────────────────────────────
# Audio helpers
# ─────────────────────────────────────────────────────────────

def float_to_pcm16(audio: np.ndarray) -> bytes:
    clamped = np.clip(audio, -1.0, 1.0)
    return (clamped * 32767.0).astype("<i2").tobytes()


def split_text(text: str, max_len: int = 90) -> list[str]:
    """Split into sentence-ish segments so streaming can start earlier."""
    text = text.strip()
    if not text:
        return []
    parts = re.split(r"(?<=[。！？!?；;…\n])", text)
    out: list[str] = []
    for part in parts:
        part = part.strip()
        while len(part) > max_len:
            cut = max(
                part.rfind("，", 0, max_len),
                part.rfind(",", 0, max_len),
                part.rfind(" ", 0, max_len),
            )
            if cut < max_len // 2:
                cut = max_len
            out.append(part[:cut].strip())
            part = part[cut:].strip()
        if part:
            out.append(part)
    return out


def chunk_text(text: str, max_len: int = 220) -> list[str]:
    """Merge sentences into chunks of at most max_len characters."""
    parts = split_text(text, max_len)
    chunks: list[str] = []
    cur = ""
    for part in parts:
        if not cur:
            cur = part
        elif len(cur) + len(part) <= max_len:
            cur += part
        else:
            chunks.append(cur)
            cur = part
    if cur:
        chunks.append(cur)
    return chunks


def wav_bytes(audio: np.ndarray, sample_rate: int) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sample_rate)
        w.writeframes(float_to_pcm16(audio))
    return buf.getvalue()


# ─────────────────────────────────────────────────────────────
# Voice store
# ─────────────────────────────────────────────────────────────

def _is_riff_wav(path: Path) -> bool:
    try:
        with path.open("rb") as f:
            head = f.read(12)
        return head[:4] == b"RIFF" and head[8:12] == b"WAVE"
    except OSError:
        return False


def _write_reference_wav(src: Path, dest: Path) -> None:
    """Decode any supported audio format and store a real PCM16 WAV.

    MLX's audio reader trusts the extension for fallback; an MP3 saved as .wav
    can decode into garbage and clone the wrong voice. Always transcode here.
    """
    data, rate = sf.read(str(src), always_2d=False, dtype="float32")
    data = np.asarray(data, dtype=np.float32)
    if data.ndim > 1:
        data = data.mean(axis=1)
    if data.size == 0 or rate <= 0:
        raise ValueError("参考音频为空")
    peak = float(np.max(np.abs(data))) or 1.0
    if peak > 1.0:
        data = data / peak
    tmp = dest.with_name(dest.name + ".tmp.wav")
    sf.write(str(tmp), data, int(rate), format="WAV", subtype="PCM_16")
    os.replace(tmp, dest)


def normalize_voice_files() -> None:
    for path in sorted(voices_dir().glob("*.wav")):
        if _is_riff_wav(path):
            continue
        try:
            _write_reference_wav(path, path)
            log("converted legacy voice to WAV: %s", path.name)
        except Exception as exc:  # noqa: BLE001
            log("failed to convert voice %s: %s", path.name, exc)


def voices_dir() -> Path:
    return Path(STATE["voices_dir"])


def safe_voice_name(name: str) -> str:
    name = unquote(name).strip()
    name = re.sub(r"[/\\\x00]", "_", name)
    name = name.replace("..", "_")
    if not name:
        raise HTTPException(status_code=400, detail="音色名不能为空")
    return name[:120]


def voice_meta_path(name: str) -> Path:
    return voices_dir() / f"{name}.json"


def voice_wav_path(name: str) -> Path:
    return voices_dir() / f"{name}.wav"


def preview_path(name: str) -> Path:
    return voices_dir() / ".previews" / f"{name}.wav"


async def ensure_preview(name: str, force: bool = False) -> Path:
    """Generate a short cached preview for a voice (no inference on playback)."""
    path = preview_path(name)
    if path.is_file() and not force:
        return path
    path.parent.mkdir(parents=True, exist_ok=True)

    if name == DEFAULT_VOICE:
        ref_audio, ref_text = None, None
    else:
        ref_audio, ref_text = resolve_voice(name, None, None)
        if not ref_audio:
            raise HTTPException(status_code=404, detail="音色不存在")

    params = _request_params({"inference_timesteps": 8, "seed": DEFAULT_SEED})
    if ref_audio is None:
        params["instruct"] = DEFAULT_INSTRUCT
    audio = await generate(PREVIEW_TEXT, ref_audio=ref_audio, ref_text=ref_text, **params)
    sf.write(str(path), np.asarray(audio, dtype=np.float32), STATE["sample_rate"], subtype="PCM_16")
    log("preview generated: %s", path.name)
    return path


def list_custom_voices() -> list[str]:
    d = voices_dir()
    if not d.is_dir():
        return []
    return sorted(
        p.stem for p in d.glob("*.wav")
        if p.is_file() and not p.name.startswith(".")
    )


def resolve_voice(
    voice: Optional[str],
    reference_wav_path: Optional[str],
    prompt_text: Optional[str],
) -> tuple[Optional[str], Optional[str]]:
    """Return (reference_wav_path, transcript)."""
    if reference_wav_path:
        return reference_wav_path, prompt_text

    if not voice or voice == DEFAULT_VOICE:
        return None, None

    name = safe_voice_name(voice)
    wav = voice_wav_path(name)
    if not wav.is_file():
        # Unknown voice: fall back to zero-shot instead of failing hard.
        log("Voice %s not found, using zero-shot", name)
        return None, None

    try:
        if not _is_riff_wav(wav):
            _write_reference_wav(wav, wav)
    except Exception as exc:  # noqa: BLE001
        log("Voice %s reference decode failed: %s", name, exc)
        return None, None

    transcript = None
    meta = voice_meta_path(name)
    if meta.is_file():
        try:
            transcript = json.loads(meta.read_text("utf-8")).get("prompt_text")
        except Exception:  # noqa: BLE001
            transcript = None
    return str(wav), (prompt_text or transcript)


# ─────────────────────────────────────────────────────────────
# App
# ─────────────────────────────────────────────────────────────

async def _prewarm_previews() -> None:
    # 后台补齐旧音色的试听缓存；新音色在创建时已经生成。
    await asyncio.sleep(1.0)
    for name in [DEFAULT_VOICE, *list_custom_voices()]:
        if preview_path(name).is_file():
            continue
        try:
            await ensure_preview(name)
        except Exception as exc:  # noqa: BLE001
            log("prewarm preview failed for %s: %s", name, exc)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    model_dir = STATE["model_dir"]
    loop = asyncio.get_running_loop()
    await loop.run_in_executor(EXECUTOR, _load_blocking, model_dir)
    if STATE.get("warmup"):
        await loop.run_in_executor(EXECUTOR, _warmup_blocking)
    log("Server ready")
    asyncio.create_task(_prewarm_previews())
    yield


app = FastAPI(lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["X-Sample-Rate", "X-Audio-Duration"],
)


@app.get("/health")
async def health():
    return {
        "status": "healthy" if STATE["model"] is not None else "loading",
        "is_processing": STATE["processing"],
        "current_job_id": STATE["job_id"],
        "model": "voxcpm2-mlx",
        "lm_cache_length": 0,
        "included_voice_cache_directories": [STATE["voices_dir"]],
        "backend": "mlx",
        "sample_rate": STATE["sample_rate"],
    }


@app.get("/voices")
async def voices():
    custom = list_custom_voices()
    return {
        "voices": [DEFAULT_VOICE, *custom],
        "count": len(custom) + 1,
        "system_voices": [DEFAULT_VOICE],
        "custom_voices": custom,
        "custom_cache_directory": STATE["voices_dir"],
        "included_voice_cache_directory": STATE["voices_dir"],
    }


@app.post("/v1/voices")
async def create_voice(request: Request):
    body = await request.json()
    name = safe_voice_name(str(body.get("voice_name", "")))
    src = body.get("reference_wav_path")
    prompt_text = body.get("prompt_text")
    replace = bool(body.get("replace"))

    if not src:
        raise HTTPException(status_code=400, detail="缺少 reference_wav_path")
    src_path = Path(str(src))
    if not src_path.is_file():
        raise HTTPException(status_code=400, detail=f"参考音频不存在: {src}")

    dest = voice_wav_path(name)
    if dest.exists() and not replace:
        raise HTTPException(status_code=409, detail=f"音色「{name}」已存在")

    voices_dir().mkdir(parents=True, exist_ok=True)
    try:
        _write_reference_wav(src_path, dest)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=400, detail=f"参考音频解码失败：{exc}")
    voice_meta_path(name).write_text(
        json.dumps({
            "name": name,
            "prompt_text": prompt_text or "",
            "createdAt": int(time.time()),
        }, ensure_ascii=False),
        encoding="utf-8",
    )
    # 离线生成试听缓存，之后点试听直接播文件，不再重新推理。
    try:
        await ensure_preview(name, force=True)
    except Exception as exc:  # noqa: BLE001
        log("preview generation failed for %s: %s", name, exc)
    return {"status": "ok", "voice": name}


@app.delete("/v1/voices/{name}")
async def delete_voice(name: str):
    req = safe_voice_name(name)
    wav = voice_wav_path(req)
    meta = voice_meta_path(req)
    if not wav.exists() and not meta.exists():
        raise HTTPException(status_code=404, detail="音色不存在")
    for p in (wav, meta, preview_path(req)):
        try:
            p.unlink()
        except FileNotFoundError:
            pass
    return {"status": "ok"}


DEFAULT_SEED = 0
DEFAULT_INSTRUCT = "A clear, natural female voice, warm and friendly."


def _request_params(body: dict) -> dict:
    seed = body.get("seed")
    if seed == "":
        seed = None
    return {
        "cfg_value": float(body.get("cfg_value") or 2.0),
        "inference_timesteps": int(body.get("inference_timesteps") or 10),
        "seed": seed,
        "max_tokens": int(body.get("max_length") or 2000),
        "instruct": body.get("control_instruction") or None,
    }


def _params_for(body: dict, ref_audio: Optional[str]) -> dict:
    params = _request_params(body)
    if ref_audio is None:
        # 零样本默认音色：固定 seed + 声音设计描述，避免每次跑出不同性别/音色。
        if params.get("seed") is None:
            params["seed"] = DEFAULT_SEED
        if not params.get("instruct"):
            params["instruct"] = DEFAULT_INSTRUCT
    elif params.get("seed") is None:
        # 克隆音色：使用稳定默认种子，同一参考音色多次生成保持一致。
        params["seed"] = DEFAULT_SEED
    return params


@app.get("/v1/voices/{name}/preview")
async def get_voice_preview(name: str):
    req = DEFAULT_VOICE if name == DEFAULT_VOICE else safe_voice_name(name)
    path = preview_path(req)
    if not path.is_file():
        raise HTTPException(status_code=404, detail="试听缓存不存在")
    return Response(
        content=path.read_bytes(),
        media_type="audio/wav",
        headers={"Cache-Control": "public, max-age=31536000, immutable"},
    )


@app.post("/v1/voices/{name}/preview")
async def make_voice_preview(name: str):
    req = DEFAULT_VOICE if name == DEFAULT_VOICE else safe_voice_name(name)
    path = await ensure_preview(req, force=False)
    return Response(content=path.read_bytes(), media_type="audio/wav")


@app.post("/v1/audio/speech")
async def speech(request: Request):
    body = await request.json()
    text = str(body.get("input") or "").strip()
    if not text:
        raise HTTPException(status_code=400, detail="文本不能为空")

    ref_audio, ref_text = resolve_voice(
        body.get("voice"), body.get("reference_wav_path"), body.get("prompt_text")
    )
    params = _params_for(body, ref_audio)

    job_id = str(uuid.uuid4())
    STATE["processing"] = True
    STATE["job_id"] = job_id
    try:
        parts = []
        async for chunk_audio, _sr in iter_text_audio(
            text, ref_audio=ref_audio, ref_text=ref_text, **params
        ):
            parts.append(chunk_audio)
        audio = np.concatenate(parts) if parts else np.zeros((0,), dtype=np.float32)
        wav = wav_bytes(audio, STATE["sample_rate"])
        return Response(
            content=wav,
            media_type="audio/wav",
            headers={
                "X-Sample-Rate": str(STATE["sample_rate"]),
                "X-Audio-Duration": f"{len(audio) / STATE['sample_rate']:.3f}",
            },
        )
    finally:
        STATE["processing"] = False
        STATE["job_id"] = None


@app.post("/v1/audio/speech/stream")
async def speech_stream(request: Request):
    body = await request.json()
    text = str(body.get("input") or "").strip()
    if not text:
        raise HTTPException(status_code=400, detail="文本不能为空")

    ref_audio, ref_text = resolve_voice(
        body.get("voice"), body.get("reference_wav_path"), body.get("prompt_text")
    )
    params = _params_for(body, ref_audio)
    sample_rate = STATE["sample_rate"]
    job_id = str(uuid.uuid4())
    CANCEL.clear()
    STATE["processing"] = True
    STATE["job_id"] = job_id
    log(
        "stream incremental chars=%d voice=%s ref=%s seed=%s",
        len(text),
        body.get("voice") or DEFAULT_VOICE,
        bool(ref_audio),
        params.get("seed"),
    )

    async def gen():
        try:
            async for audio, sr in iter_text_audio(
                text, ref_audio=ref_audio, ref_text=ref_text, **params
            ):
                if CANCEL.is_set():
                    break
                pcm = float_to_pcm16(audio)
                chunk = max(1, sr // 4) * 2  # ~0.25 s, bytes
                for i in range(0, len(pcm), chunk):
                    if CANCEL.is_set():
                        break
                    yield pcm[i:i + chunk]
        finally:
            STATE["processing"] = False
            STATE["job_id"] = None

    return StreamingResponse(
        gen(),
        media_type="application/octet-stream",
        headers={
            "X-Sample-Rate": str(sample_rate),
            "Access-Control-Expose-Headers": "X-Sample-Rate",
        },
    )


@app.post("/v1/audio/speech/playback")
async def playback(request: Request):
    body = await request.json()
    text = str(body.get("input") or "").strip()
    if not text:
        raise HTTPException(status_code=400, detail="文本不能为空")
    ref_audio, ref_text = resolve_voice(
        body.get("voice"), body.get("reference_wav_path"), body.get("prompt_text")
    )
    params = _params_for(body, ref_audio)

    STATE["processing"] = True
    try:
        parts = []
        async for chunk_audio, _sr in iter_text_audio(
            text, ref_audio=ref_audio, ref_text=ref_text, **params
        ):
            parts.append(chunk_audio)
        audio = np.concatenate(parts) if parts else np.zeros((0,), dtype=np.float32)
        try:
            import sounddevice as sd
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(status_code=500, detail=f"无法访问音频设备: {exc}")
        sd.play(audio, STATE["sample_rate"])
        sd.wait()
        return {"status": "ok"}
    finally:
        STATE["processing"] = False


@app.post("/v1/audio/speech/cancel")
async def cancel():
    CANCEL.set()
    return {"status": "cancelled"}


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--model-dir", required=True)
    parser.add_argument("--voices-dir", required=True)
    parser.add_argument("--warmup", action="store_true")
    args = parser.parse_args()

    STATE["model_dir"] = os.path.abspath(args.model_dir)
    STATE["voices_dir"] = os.path.abspath(args.voices_dir)
    STATE["warmup"] = args.warmup
    os.makedirs(STATE["voices_dir"], exist_ok=True)
    normalize_voice_files()
    _watch_parent()

    uvicorn.run(app, host=args.host, port=args.port, log_level="info")


if __name__ == "__main__":
    main()

"""Single-pass VoxCPM2 generation with incremental VAE decoding.

The upstream `Model.generate` decodes the full feature sequence at the end:
consistent speaker, but first audio waits for the whole text.  `generate_stream`
keeps the same autoregressive pass (so the voice never changes) but decodes
overlapping feature windows while generating and yields audio chunks.

Only zero-shot / reference-cloning modes are used by VoxStudio.  Continuation
modes fall back to the upstream full generation.
"""
from __future__ import annotations

import time
import types
from typing import Optional

import mlx.core as mx
import mlx.nn as nn
import numpy as np

from mlx_audio.tts.models.voxcpm2.voxcpm2 import _audio_indices, Model


def _decode_window(
    model: Model,
    feats: list,
    start: int,
    end: int,
    skip_patches: int,
    patch_samples: int,
) -> np.ndarray:
    window = feats[start:end]
    all_feats = mx.concatenate(window, axis=1)  # (1, patches, P, D)
    b = all_feats.shape[0]
    flat = all_feats.reshape(b, -1, model.feat_dim)
    audio = model.audio_vae.decode(flat)
    audio = np.asarray(audio, dtype=np.float32).reshape(-1)
    # The causal decoder appends a small fixed padding tail (8 samples at 48k).
    # Trim it so overlapping windows align sample-exactly with a full decode.
    expected = (end - start) * patch_samples
    if audio.size > expected:
        audio = audio[:expected]
    elif audio.size < expected:
        audio = np.pad(audio, (0, expected - audio.size))
    skip = max(0, skip_patches * patch_samples)
    return audio[skip:] if skip < len(audio) else np.zeros((0,), dtype=np.float32)


def generate_stream(
    self: Model,
    text: str,
    *,
    max_tokens: int = 2000,
    min_tokens: int = 2,
    ref_text: Optional[str] = None,
    ref_audio=None,
    prompt_text: Optional[str] = None,
    prompt_audio=None,
    inference_timesteps: int = 10,
    cfg_value: float = 2.0,
    streaming_prefix_len: int = 4,
    warmup_patches: int = 0,
    instruct: Optional[str] = None,
    chunk_patches: int = 2,
    overlap_patches: int = 3,
    cfg_scale: Optional[float] = None,
    ddpm_steps: Optional[int] = None,
    **kwargs,
):
    if self.tokenizer is None:
        raise ValueError("Tokenizer not loaded")
    if not isinstance(text, str):
        raise TypeError(f"Expected string for text, got {type(text)}")
    max_tokens = int(max_tokens or 2000)
    warmup_patches = int(warmup_patches or 0)
    chunk_patches = max(1, int(chunk_patches))

    if cfg_scale is not None:
        cfg_value = max(cfg_scale, 2.0)
    if ddpm_steps is not None:
        inference_timesteps = ddpm_steps
    if instruct:
        text = f"({instruct}){text}"
        if warmup_patches > 1:
            warmup_patches = 1

    scale_emb = self.args.lm_config.scale_emb if self.args.lm_config.use_mup else 1.0
    latent_dim = self.audio_vae.latent_dim
    has_ref = ref_audio is not None
    has_prompt = prompt_audio is not None and prompt_text is not None

    # Continuation mode: prompt_text + prompt_audio carry the previous chunk's
    # prosody so a new text chunk does not restart the voice.  The prefix layout
    # mirrors Model.generate's mode 2/4, but decoding stays incremental below.
    if has_prompt:
        combined_text = prompt_text + text
        text_ids = self._tokenize(combined_text)
    else:
        text_ids = self._tokenize(text)
    text_token = mx.array(text_ids + [self.audio_start_token], dtype=mx.int32)
    text_length = text_token.shape[0]
    text_pad_feat = mx.zeros((text_length, self.patch_size, latent_dim))

    if has_ref:
        ref_feat = self._encode_wav(ref_audio, padding_mode="right")
        ref_tokens, ref_feats, ref_t_mask, ref_a_mask = self._make_ref_prefix(ref_feat)

    if has_prompt:
        prompt_feat = self._encode_wav(prompt_audio, padding_mode="left")
        prompt_len = prompt_feat.shape[0]
        prompt_pad_token = mx.zeros(prompt_len, dtype=mx.int32)
        prompt_t_mask = mx.zeros(prompt_len, dtype=mx.float32)
        prompt_a_mask = mx.ones(prompt_len, dtype=mx.float32)

    if has_ref and has_prompt:
        text_token = mx.concatenate([ref_tokens, text_token, prompt_pad_token])
        audio_feat = mx.concatenate([ref_feats, text_pad_feat, prompt_feat], axis=0)
        text_mask = mx.concatenate(
            [ref_t_mask, mx.ones(text_length, dtype=mx.float32), prompt_t_mask]
        )
        audio_mask = mx.concatenate(
            [ref_a_mask, mx.zeros(text_length, dtype=mx.float32), prompt_a_mask]
        )
    elif has_ref:
        text_token = mx.concatenate([ref_tokens, text_token])
        audio_feat = mx.concatenate([ref_feats, text_pad_feat], axis=0)
        text_mask = mx.concatenate(
            [ref_t_mask, mx.ones(text_length, dtype=mx.float32)]
        )
        audio_mask = mx.concatenate(
            [ref_a_mask, mx.zeros(text_length, dtype=mx.float32)]
        )
    elif has_prompt:
        text_token = mx.concatenate([text_token, prompt_pad_token])
        audio_feat = mx.concatenate([text_pad_feat, prompt_feat], axis=0)
        text_mask = mx.concatenate(
            [mx.ones(text_length, dtype=mx.float32), prompt_t_mask]
        )
        audio_mask = mx.concatenate(
            [mx.zeros(text_length, dtype=mx.float32), prompt_a_mask]
        )
    else:
        audio_feat = text_pad_feat
        text_mask = mx.ones(text_length, dtype=mx.float32)
        audio_mask = mx.zeros(text_length, dtype=mx.float32)

    token_count = len(text_ids)
    text_token = text_token[None, :]
    audio_feat = audio_feat[None, :, :, :]
    text_embed = self.base_lm.embed_tokens(text_token) * scale_emb
    dtype = text_embed.dtype
    text_mask = text_mask[None, :].astype(dtype)
    audio_mask = audio_mask[None, :].astype(dtype)
    feat_embed = self.feat_encoder(audio_feat.astype(dtype))
    feat_embed = self.enc_to_lm_proj(feat_embed)
    combined_embed = (
        text_mask[:, :, None] * text_embed + audio_mask[:, :, None] * feat_embed
    )

    prefix_feat_cond = audio_feat[:, -1, :, :]

    enc_outputs, lm_cache = self.base_lm(combined_embed)
    enc_outputs = (
        self.fsq_layer(enc_outputs) * audio_mask[:, :, None]
        + enc_outputs * text_mask[:, :, None]
    )
    lm_hidden = enc_outputs[:, -1, :]
    residual_input = self.fusion_concat_proj(
        mx.concatenate([enc_outputs, audio_mask[:, :, None] * feat_embed], axis=-1)
    )
    residual_outputs, res_cache = self.residual_lm(residual_input)
    residual_hidden = residual_outputs[:, -1, :]

    pred_feat_seq: list = []
    if has_prompt:
        # Seed the incremental decoder with the tail of the prompt audio so the
        # first generated samples keep the previous chunk's acoustic context.
        audio_indices = _audio_indices(audio_mask)
        context_len = min(max(0, int(streaming_prefix_len) - 1), len(audio_indices))
        if context_len > 0:
            last_indices = audio_indices[-context_len:]
            pred_feat_seq = [
                audio_feat[:, int(idx), :, :][:, None, :, :] for idx in last_indices
            ]
    prompt_context = len(pred_feat_seq)
    yielded_patches = prompt_context
    patch_samples = int(self.patch_size * self.audio_vae.decode_chunk_size)
    warmup_patches = warmup_patches if warmup_patches > 0 else 0
    # Continuation already has acoustic context; no warmup patches are dropped.
    if has_prompt:
        warmup_patches = 0

    def emit_until(end: int) -> np.ndarray:
        nonlocal yielded_patches
        start = max(0, yielded_patches - overlap_patches)
        skip_patches = yielded_patches - start
        audio = _decode_window(self, pred_feat_seq, start, end, skip_patches, patch_samples)
        yielded_patches = end
        return audio

    for i in range(max_tokens + warmup_patches):
        dit_h1 = self.lm_to_dit_proj(lm_hidden)
        dit_h2 = self.res_to_dit_proj(residual_hidden)
        dit_h = mx.concatenate([dit_h1, dit_h2], axis=-1)
        cond_in = prefix_feat_cond.transpose(0, 2, 1)
        pred_feat = self.feat_decoder.sample(
            mu=dit_h,
            n_timesteps=inference_timesteps,
            patch_size=self.patch_size,
            cond=cond_in,
            cfg_value=cfg_value,
        )
        pred_feat = pred_feat.transpose(0, 2, 1)
        if i >= warmup_patches:
            pred_feat_seq.append(pred_feat[:, None, :, :])

        curr_embed = self.feat_encoder(pred_feat[:, None, :, :].astype(dtype))
        curr_embed = self.enc_to_lm_proj(curr_embed)
        stop_logits = self.stop_head(nn.silu(self.stop_proj(lm_hidden)))
        stop_flag = mx.argmax(stop_logits, axis=-1).item()
        real_steps = i - warmup_patches
        if real_steps > min_tokens and stop_flag == 1:
            break

        new_lm_out, lm_cache = self.base_lm(inputs_embeds=curr_embed, cache=lm_cache)
        lm_hidden = new_lm_out[:, -1, :]
        lm_hidden = self.fsq_layer(lm_hidden)
        curr_residual_input = self.fusion_concat_proj(
            mx.concatenate([lm_hidden[:, None, :], curr_embed], axis=-1)
        )
        new_res_out, res_cache = self.residual_lm(
            inputs_embeds=curr_residual_input, cache=res_cache
        )
        residual_hidden = new_res_out[:, -1, :]
        prefix_feat_cond = pred_feat

        # 边生成边解码：单次 AR 上下文保证音色一致。
        if len(pred_feat_seq) - yielded_patches >= chunk_patches:
            audio = emit_until(len(pred_feat_seq))
            if audio.size:
                yield audio, self.sample_rate

    if len(pred_feat_seq) > yielded_patches:
        audio = emit_until(len(pred_feat_seq))
        if audio.size:
            yield audio, self.sample_rate

    _ = token_count


def attach_generate_stream(model: Model) -> None:
    model.generate_stream = types.MethodType(generate_stream, model)

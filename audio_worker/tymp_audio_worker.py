#!/usr/bin/env python3
"""
Tymp Studio Open-Source ONNX Audio Arranging Worker (Apache-2.0)

Self-contained NDJSON stdio worker managed by Go `internal/audiotools`:
  - Zero GPL / zero PyTorch dependencies (uses onnxruntime [MIT], numpy [BSD-3],
    scipy [BSD-3], soundfile [BSD-3] with stdlib `wave` fallback).
  - Isolates protocol stdout (`fd 1 -> stderr`) before importing native libraries.
  - Reads stdin as raw UTF-8 bytes (`sys.stdin.buffer`) so non-ASCII Windows paths
    never suffer GBK/CP936 mojibake or crashes.
  - Supports UVR MDX-Net ONNX models (`Kim_Vocal_2.onnx`, `UVR_MDXNET_KARA_2.onnx`,
    `UVR-MDX-NET-Inst_HQ_3.onnx`, and custom MDX-Net `.onnx` models) for studio-grade
    Lead Vocal / Backing Harmony / Instrumental stem separation.
  - Supports Spotify Basic Pitch ONNX (`nmp.onnx`, Apache-2.0) for polyphonic piano
    and vocal audio-to-note transcription with exact 88-bin note/onset tensor selection
    and drift-free overlap stitching.
"""
from __future__ import annotations

import fractions
import json
import math
import os
import sys
import traceback
import wave
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

# Isolate protocol stdout BEFORE importing onnxruntime/numpy/scipy so C++ logs go to stderr
_PROTO_FD = os.dup(1)
os.dup2(2, 1)
_PROTO_OUT = os.fdopen(_PROTO_FD, "w", encoding="utf-8", buffering=1)

try:
    import numpy as np  # type: ignore
except Exception:
    np = None  # type: ignore

try:
    import scipy.signal as sp_signal  # type: ignore
except Exception:
    sp_signal = None  # type: ignore

try:
    import onnxruntime as ort  # type: ignore
except Exception:
    ort = None  # type: ignore

try:
    import soundfile as sf  # type: ignore
except Exception:
    sf = None  # type: ignore


MAX_DURATION_SEC = 1200.0  # 20 minutes hard ceiling (prevents OOM DoS)
MIN_SAMPLE_RATE = 8000
MAX_SAMPLE_RATE = 192000

# Cache keyed by (resolved_path, mtime_ns, size) so replaced models never run stale weights
_SESSION_CACHE: Dict[Tuple[str, int, int], Any] = {}


def _emit(obj: Dict[str, Any]) -> None:
    _PROTO_OUT.write(json.dumps(obj, ensure_ascii=False, allow_nan=False) + "\n")
    _PROTO_OUT.flush()


def _get_session(model_path: str) -> Any:
    if ort is None:
        raise RuntimeError("onnxruntime 未安装，无法运行 ONNX 神经模型")
    rp = Path(model_path).resolve()
    st = rp.stat()
    key = (str(rp), st.st_mtime_ns, st.st_size)
    if key in _SESSION_CACHE:
        return _SESSION_CACHE[key]
    # Keep at most 2 cached ONNX sessions in RAM to avoid blowing desktop/VPS memory
    if len(_SESSION_CACHE) >= 2:
        _SESSION_CACHE.clear()
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = max(1, min(4, os.cpu_count() or 2))
    opts.inter_op_num_threads = 1
    avail = ort.get_available_providers()
    providers = [pr for pr in ("CUDAExecutionProvider", "DmlExecutionProvider", "CPUExecutionProvider") if pr in avail]
    if not providers:
        providers = ["CPUExecutionProvider"]
    sess = ort.InferenceSession(str(rp), sess_options=opts, providers=providers)
    _SESSION_CACHE[key] = sess
    return sess


def _read_wav_stereo(path: str) -> Tuple[Any, int]:
    """Reads WAV into sanitized finite float32 array of shape (2, N) and validated sample_rate."""
    if np is None:
        raise RuntimeError("numpy 未安装")
    if sf is not None:
        info = sf.info(path)
        sr = int(info.samplerate)
        if sr < MIN_SAMPLE_RATE or sr > MAX_SAMPLE_RATE:
            raise RuntimeError(f"不支持的音频采样率 {sr} Hz（允许范围 {MIN_SAMPLE_RATE}-{MAX_SAMPLE_RATE} Hz）")
        if info.frames <= 0:
            raise RuntimeError("音频文件为空（0 采样点）")
        if info.frames / float(sr) > MAX_DURATION_SEC:
            raise RuntimeError(f"音频时长超过 {int(MAX_DURATION_SEC // 60)} 分钟上限")
        data, sr = sf.read(path, dtype="float32", always_2d=True)
        if data.shape[1] == 1:
            stereo = np.stack([data[:, 0], data[:, 0]], axis=0)
        else:
            stereo = np.stack([data[:, 0], data[:, 1]], axis=0)
    else:
        with wave.open(path, "rb") as wf:
            ch = wf.getnchannels()
            sw = wf.getsampwidth()
            sr = int(wf.getframerate())
            nframes = wf.getnframes()
            if sr < MIN_SAMPLE_RATE or sr > MAX_SAMPLE_RATE:
                raise RuntimeError(f"不支持的音频采样率 {sr} Hz（允许范围 {MIN_SAMPLE_RATE}-{MAX_SAMPLE_RATE} Hz）")
            if ch <= 0 or nframes <= 0:
                raise RuntimeError("音频文件为空或声道数无效")
            if nframes / float(sr) > MAX_DURATION_SEC:
                raise RuntimeError(f"音频时长超过 {int(MAX_DURATION_SEC // 60)} 分钟上限")
            raw = wf.readframes(nframes)
        if sw == 2:
            arr = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
        elif sw == 3:
            b = np.frombuffer(raw, dtype=np.uint8).reshape(-1, 3)
            vals = (b[:, 0].astype(np.int32) | (b[:, 1].astype(np.int32) << 8) | (b[:, 2].astype(np.int32) << 16))
            vals = np.where(vals & 0x800000, vals | ~0xFFFFFF, vals)
            arr = vals.astype(np.float32) / 8388608.0
        elif sw == 4:
            arr = np.frombuffer(raw, dtype="<i4").astype(np.float32) / 2147483648.0
        else:
            raise RuntimeError(f"不支持的 WAV 位深: {sw * 8}-bit")
        arr = arr.reshape(-1, ch)
        if ch == 1:
            stereo = np.stack([arr[:, 0], arr[:, 0]], axis=0)
        else:
            stereo = np.stack([arr[:, 0], arr[:, 1]], axis=0)

    stereo = np.ascontiguousarray(stereo, dtype=np.float32)
    np.nan_to_num(stereo, copy=False, nan=0.0, posinf=1.0, neginf=-1.0)
    np.clip(stereo, -1.0, 1.0, out=stereo)
    return stereo, int(sr)


def _write_wav_stereo(path: str, stereo: Any, sr: int) -> None:
    """Writes sanitized float32 (2, N) array to 16-bit PCM stereo WAV safely."""
    clean = np.nan_to_num(stereo, copy=True, nan=0.0, posinf=1.0, neginf=-1.0)
    clipped = np.clip(clean, -1.0, 1.0)
    if sf is not None:
        sf.write(path, clipped.T, sr, subtype="PCM_16")
        return
    pcm = np.round(clipped.T * 32767.0).astype("<i2")
    with wave.open(path, "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(pcm.tobytes())


def _resample_stereo(stereo: Any, src_sr: int, dst_sr: int) -> Any:
    if src_sr == dst_sr or stereo.shape[1] == 0:
        return stereo
    if sp_signal is not None:
        # Limit rational factor so adversarial coprime rates (e.g. 44101 -> 44100) never build huge FIR filters
        frac = fractions.Fraction(dst_sr, src_sr).limit_denominator(256)
        up, down = frac.numerator, frac.denominator
        out_l = sp_signal.resample_poly(stereo[0], up, down).astype(np.float32)
        out_r = sp_signal.resample_poly(stereo[1], up, down).astype(np.float32)
        return np.stack([out_l, out_r], axis=0)
    ratio = dst_sr / float(src_sr)
    n_out = max(1, int(round(stereo.shape[1] * ratio)))
    xp = np.linspace(0.0, 1.0, stereo.shape[1], dtype=np.float32)
    xnew = np.linspace(0.0, 1.0, n_out, dtype=np.float32)
    return np.stack([
        np.interp(xnew, xp, stereo[0]).astype(np.float32),
        np.interp(xnew, xp, stereo[1]).astype(np.float32),
    ], axis=0)


def _stft_mdx(wave_2ch: Any, n_fft: int, hop: int, dim_f: int) -> Any:
    """Computes MDX-Net 4-channel complex spectrogram [1, 4, dim_f, T] matching PyTorch STFT."""
    win = np.hanning(n_fft + 1)[:-1].astype(np.float32)
    pad = n_fft // 2
    src = wave_2ch
    if src.shape[1] < 2:
        src = np.pad(src, ((0, 0), (0, 2 - src.shape[1])), mode="constant")
    pad_mode = "reflect" if src.shape[1] > pad else "constant"
    padded = np.pad(src, ((0, 0), (pad, pad)), mode=pad_mode)
    if padded.shape[1] < n_fft:
        padded = np.pad(padded, ((0, 0), (0, n_fft - padded.shape[1])), mode="constant")
    n_frames = 1 + max(0, (padded.shape[1] - n_fft) // hop)
    spec = np.zeros((4, dim_f, n_frames), dtype=np.float32)
    for ch in range(2):
        stride = padded[ch].strides[0]
        frames = np.lib.stride_tricks.as_strided(
            padded[ch],
            shape=(n_frames, n_fft),
            strides=(hop * stride, stride),
        )
        fft_res = np.fft.rfft(frames * win[None, :], axis=1)  # (n_frames, n_fft//2 + 1)
        use_f = min(dim_f, fft_res.shape[1])
        fft_crop = fft_res[:, :use_f].T  # (use_f, n_frames)
        spec[ch * 2, :use_f, :] = fft_crop.real.astype(np.float32)
        spec[ch * 2 + 1, :use_f, :] = fft_crop.imag.astype(np.float32)
    return spec[None, :, :, :]


def _istft_mdx(spec_4ch: Any, n_fft: int, hop: int, length: int) -> Any:
    """Inverse STFT from MDX-Net output [1, 4, dim_f, T] back to stereo float32 (2, length)."""
    win = np.hanning(n_fft + 1)[:-1].astype(np.float32)
    win_sq = win * win
    dim_f = spec_4ch.shape[2]
    n_frames = spec_4ch.shape[3]
    n_bins = n_fft // 2 + 1
    pad = n_fft // 2
    out_len = (n_frames - 1) * hop + n_fft
    out = np.zeros((2, out_len), dtype=np.float32)
    norm = np.zeros(out_len, dtype=np.float32)

    for fi in range(n_frames):
        s = fi * hop
        norm[s : s + n_fft] += win_sq

    for ch in range(2):
        full_spec = np.zeros((n_frames, n_bins), dtype=np.complex64)
        real_p = spec_4ch[0, ch * 2].T  # (n_frames, dim_f)
        imag_p = spec_4ch[0, ch * 2 + 1].T
        use_f = min(dim_f, n_bins)
        full_spec[:, :use_f] = real_p[:, :use_f] + 1j * imag_p[:, :use_f]
        frames = np.fft.irfft(full_spec, n=n_fft, axis=1).astype(np.float32) * win[None, :]
        for fi in range(n_frames):
            s = fi * hop
            out[ch, s : s + n_fft] += frames[fi]

    safe_norm = np.where(norm > 1e-8, norm, 1.0)
    out /= safe_norm[None, :]
    trimmed = out[:, pad : pad + length]
    if trimmed.shape[1] < length:
        trimmed = np.pad(trimmed, ((0, 0), (0, length - trimmed.shape[1])), mode="constant")
    np.nan_to_num(trimmed, copy=False, nan=0.0, posinf=1.0, neginf=-1.0)
    return trimmed


def _run_mdx_onnx(stereo_44k: Any, model_cfg: Dict[str, Any]) -> Any:
    """Runs chunked overlap-add MDX-Net ONNX separation on 44.1 kHz stereo float32 (2, N)."""
    sess = _get_session(model_cfg["path"])
    inp = sess.get_inputs()[0]
    in_name = inp.name
    shape = inp.shape

    def _int_dim(v: Any, fallback: int) -> int:
        return int(v) if isinstance(v, int) and v > 0 else fallback

    dim_f = int(model_cfg.get("dimF") or _int_dim(shape[2] if len(shape) >= 4 else 0, 2048))
    dim_t = int(model_cfg.get("dimT") or _int_dim(shape[3] if len(shape) >= 4 else 0, 256))
    n_fft = int(model_cfg.get("nFft") or max(2048, dim_f * 2))
    hop = int(model_cfg.get("hop") or 1024)
    compensate = float(model_cfg.get("compensate") or 1.0)

    total_samples = stereo_44k.shape[1]
    chunk_samples = hop * (dim_t - 1)
    if chunk_samples <= 0:
        chunk_samples = 44100 * 5
    # 25% overlap with smooth raised-cosine crossfade between chunks
    step_samples = max(hop, int(chunk_samples * 0.75))
    fade_len = chunk_samples - step_samples

    out = np.zeros((2, total_samples), dtype=np.float32)
    weight = np.zeros(total_samples, dtype=np.float32)

    chunk_win = np.ones(chunk_samples, dtype=np.float32)
    if fade_len > 16:
        ramp = 0.5 * (1.0 - np.cos(np.pi * np.linspace(0.0, 1.0, fade_len, dtype=np.float32)))
        chunk_win[:fade_len] = ramp
        chunk_win[-fade_len:] = ramp[::-1]

    pos = 0
    while pos < total_samples:
        end = min(total_samples, pos + chunk_samples)
        seg = stereo_44k[:, pos:end]
        actual = seg.shape[1]
        if actual < chunk_samples:
            seg = np.pad(seg, ((0, 0), (0, chunk_samples - actual)), mode="constant")

        spec = _stft_mdx(seg, n_fft=n_fft, hop=hop, dim_f=dim_f)
        cur_t = spec.shape[3]
        if cur_t < dim_t:
            spec = np.pad(spec, ((0, 0), (0, 0), (0, 0), (0, dim_t - cur_t)), mode="constant")
        elif cur_t > dim_t:
            spec = spec[:, :, :, :dim_t]

        pred_spec = sess.run(None, {in_name: spec.astype(np.float32, copy=False)})[0]
        pred_wave = _istft_mdx(pred_spec, n_fft=n_fft, hop=hop, length=chunk_samples) * compensate

        # Preserve fade-in on non-first chunks; only suppress trailing fade-out beyond step_samples on the final chunk
        w = chunk_win[:actual].copy()
        if pos == 0 and fade_len > 16:
            w[: min(fade_len, actual)] = 1.0
        if end >= total_samples and fade_len > 16 and actual > step_samples:
            w[step_samples:actual] = 1.0

        out[:, pos:end] += pred_wave[:, :actual] * w[None, :]
        weight[pos:end] += w
        if end >= total_samples:
            break
        pos += step_samples

    safe_w = np.where(weight > 1e-8, weight, 1.0)
    out /= safe_w[None, :]
    np.nan_to_num(out, copy=False, nan=0.0, posinf=1.0, neginf=-1.0)
    return np.clip(out, -1.0, 1.0)


def _handle_separate(req: Dict[str, Any]) -> Dict[str, Any]:
    input_wav = str(req.get("inputWav") or "")
    output_dir = str(req.get("outputDir") or "")
    mode = str(req.get("mode") or "vocal")
    if not input_wav or not os.path.isfile(input_wav):
        raise RuntimeError("输入音频文件不存在")
    if not output_dir:
        raise RuntimeError("未指定输出目录")
    os.makedirs(output_dir, exist_ok=True)

    stereo, sr = _read_wav_stereo(input_wav)
    orig_len = stereo.shape[1]
    stereo_44k = _resample_stereo(stereo, sr, 44100)

    stems: List[Dict[str, str]] = []

    def _save_stem(key: str, label: str, audio_44k: Any) -> None:
        out_audio = _resample_stereo(audio_44k, 44100, sr)
        if out_audio.shape[1] > orig_len:
            out_audio = out_audio[:, :orig_len]
        elif out_audio.shape[1] < orig_len:
            out_audio = np.pad(out_audio, ((0, 0), (0, orig_len - out_audio.shape[1])))
        fname = f"{key}.wav"
        fpath = os.path.join(output_dir, fname)
        _write_wav_stereo(fpath, out_audio, sr)
        stems.append({"id": key, "label": label, "file": fname})

    vocal_cfg = req.get("vocalModel")
    karaoke_cfg = req.get("karaokeModel")
    inst_cfg = req.get("instModel")

    if mode == "vocal_harmony" and vocal_cfg and karaoke_cfg:
        pred1 = _run_mdx_onnx(stereo_44k, vocal_cfg)
        if vocal_cfg.get("targetStem") == "instrumental":
            inst = pred1
            all_vocals = np.clip(stereo_44k - inst, -1.0, 1.0)
        else:
            all_vocals = pred1
            inst = np.clip(stereo_44k - all_vocals, -1.0, 1.0)
        pred2 = _run_mdx_onnx(all_vocals, karaoke_cfg)
        if karaoke_cfg.get("targetStem") == "lead_vocal":
            lead_vocal = pred2
            harmony = np.clip(all_vocals - lead_vocal, -1.0, 1.0)
        else:
            harmony = pred2
            lead_vocal = np.clip(all_vocals - harmony, -1.0, 1.0)
        _save_stem("lead_vocal", "主唱 (Lead Vocal)", lead_vocal)
        _save_stem("harmony", "和声 / 伴唱 (Harmony)", harmony)
        _save_stem("instrumental", "纯伴奏 (Instrumental)", inst)
    elif mode == "karaoke" and karaoke_cfg:
        pred = _run_mdx_onnx(stereo_44k, karaoke_cfg)
        if karaoke_cfg.get("targetStem") == "lead_vocal":
            lead_vocal = pred
            backing = np.clip(stereo_44k - lead_vocal, -1.0, 1.0)
        else:
            backing = pred
            lead_vocal = np.clip(stereo_44k - backing, -1.0, 1.0)
        _save_stem("lead_vocal", "主唱 (Lead Vocal)", lead_vocal)
        _save_stem("harmony", "和声与伴奏 (Backing / Harmony)", backing)
    elif mode == "instrumental" and inst_cfg:
        inst = _run_mdx_onnx(stereo_44k, inst_cfg)
        vocals = np.clip(stereo_44k - inst, -1.0, 1.0)
        _save_stem("vocals", "人声 (Vocals)", vocals)
        _save_stem("instrumental", "伴奏 (Instrumental)", inst)
    elif vocal_cfg:
        pred = _run_mdx_onnx(stereo_44k, vocal_cfg)
        if vocal_cfg.get("targetStem") == "instrumental":
            inst = pred
            vocals = np.clip(stereo_44k - inst, -1.0, 1.0)
        else:
            vocals = pred
            inst = np.clip(stereo_44k - vocals, -1.0, 1.0)
        _save_stem("vocals", "主唱 / 人声 (Vocals)", vocals)
        _save_stem("instrumental", "伴奏 (Instrumental)", inst)
    else:
        raise RuntimeError("未找到对应模式所需的已安装 ONNX 分轨模型")

    return {"stems": stems, "sampleRate": sr, "durationSec": round(orig_len / float(max(1, sr)), 3)}


def _select_basic_pitch_outputs(out_metas: List[Any]) -> Tuple[int, int]:
    """
    Identifies (note_out_idx, onset_out_idx) robustly across Spotify `icassp_2022/nmp.onnx`
    (StatefulPartitionedCall:0=contour[264], :1=note[88], :2=onset[88]) and named exports.
    """
    note_idx: Optional[int] = None
    onset_idx: Optional[int] = None
    bins88: List[int] = []

    for idx, om in enumerate(out_metas):
        nm = (om.name or "").lower()
        sh = om.shape or []
        last_dim = sh[-1] if len(sh) >= 1 and isinstance(sh[-1], int) else None
        if last_dim == 88:
            bins88.append(idx)
        # Skip 264-bin pitch contour outputs explicitly
        if last_dim == 264 or "contour" in nm:
            continue
        if "onset" in nm or nm.endswith(":2"):
            if onset_idx is None:
                onset_idx = idx
        elif "note" in nm or "frame" in nm or nm.endswith(":1"):
            if note_idx is None:
                note_idx = idx

    if note_idx is None:
        if len(bins88) >= 1:
            note_idx = bins88[0]
        else:
            note_idx = 0
    if onset_idx is None:
        if len(bins88) >= 2:
            onset_idx = next((i for i in bins88 if i != note_idx), bins88[0])
        else:
            onset_idx = note_idx
    return note_idx, onset_idx


def _handle_transcribe_basic_pitch(req: Dict[str, Any]) -> Dict[str, Any]:
    """Runs Spotify Basic Pitch ONNX (`nmp.onnx`) for polyphonic piano / melody note transcription."""
    input_wav = str(req.get("inputWav") or "")
    model_path = str(req.get("modelPath") or "")
    onset_thresh = float(req.get("onsetThresh") or 0.5)
    frame_thresh = float(req.get("frameThresh") or 0.3)
    min_note_ms = float(req.get("minNoteMs") or 65.0)
    if not input_wav or not os.path.isfile(input_wav):
        raise RuntimeError("输入音频文件不存在")
    if not model_path or not os.path.isfile(model_path):
        raise RuntimeError("Basic Pitch ONNX 模型文件不存在")

    stereo, sr = _read_wav_stereo(input_wav)
    mono = 0.5 * (stereo[0] + stereo[1])
    if sr != 22050:
        mono_2ch = _resample_stereo(np.stack([mono, mono], axis=0), sr, 22050)
        mono = mono_2ch[0]
    target_sr = 22050
    hop = 256
    win_samples = 43844  # Standard Basic Pitch window (~172 frames)
    overlap_frames = 30
    half_overlap = overlap_frames // 2

    sess = _get_session(model_path)
    in_meta = sess.get_inputs()[0]
    in_name = in_meta.name
    in_shape = in_meta.shape
    if len(in_shape) >= 2 and isinstance(in_shape[1], int) and in_shape[1] > 1000:
        win_samples = int(in_shape[1])

    overlap_samples = overlap_frames * hop
    step_samples = max(hop * 16, win_samples - overlap_samples)
    note_out_idx, onset_out_idx = _select_basic_pitch_outputs(sess.get_outputs())

    total = mono.shape[0]
    duration_sec = total / float(target_sr)
    # Prepend half-overlap zeros (matching official Basic Pitch unwrap_output) so every chunk
    # yields an exact non-overlapping interior slice [half_overlap : n_t - half_overlap] with 0 drift!
    padded_mono = np.pad(mono, (half_overlap * hop, 0), mode="constant")
    expected_frames = max(1, int(math.ceil(total / float(hop))))

    all_notes_prob: List[Any] = []
    all_onsets_prob: List[Any] = []
    pos = 0
    while pos < padded_mono.shape[0]:
        seg = padded_mono[pos : pos + win_samples]
        if seg.shape[0] < win_samples:
            seg = np.pad(seg, (0, win_samples - seg.shape[0]), mode="constant")
        if len(in_shape) == 3:
            feed = seg.reshape(1, win_samples, 1).astype(np.float32)
        else:
            feed = seg.reshape(1, win_samples).astype(np.float32)
        outs = sess.run(None, {in_name: feed})
        n_mat = np.asarray(outs[note_out_idx])[0]
        o_mat = np.asarray(outs[onset_out_idx])[0] if onset_out_idx < len(outs) else n_mat
        # Unwrap exact interior frames (trimming half_overlap from BOTH start and end)
        n_t = n_mat.shape[0]
        if n_t > overlap_frames:
            n_mat = n_mat[half_overlap : n_t - half_overlap]
            o_mat = o_mat[half_overlap : n_t - half_overlap]
        all_notes_prob.append(n_mat)
        all_onsets_prob.append(o_mat)
        if pos + win_samples >= padded_mono.shape[0]:
            break
        pos += step_samples

    if not all_notes_prob:
        return {"notes": [], "durationSec": round(duration_sec, 3)}

    notes_mat = np.concatenate(all_notes_prob, axis=0)[:expected_frames]
    onsets_mat = np.concatenate(all_onsets_prob, axis=0)[:expected_frames]
    np.nan_to_num(notes_mat, copy=False, nan=0.0, posinf=1.0, neginf=0.0)
    np.nan_to_num(onsets_mat, copy=False, nan=0.0, posinf=1.0, neginf=0.0)

    frame_sec = hop / float(target_sr)
    min_frames = max(1, int(round((min_note_ms / 1000.0) / frame_sec)))
    n_frames, n_bins = notes_mat.shape[0], min(88, notes_mat.shape[1])

    events: List[Dict[str, Any]] = []
    for p in range(n_bins):
        midi = 21 + p  # Basic Pitch bin 0 = A0 (MIDI 21)
        active = False
        start_f = 0
        peak_conf = 0.0
        for f in range(n_frames):
            val = float(notes_mat[f, p])
            ons = float(onsets_mat[f, p])
            if not active:
                if val >= frame_thresh and (ons >= onset_thresh or val >= max(onset_thresh, frame_thresh + 0.15)):
                    active = True
                    start_f = f
                    peak_conf = max(val, ons)
            else:
                if ons >= onset_thresh and f - start_f >= min_frames and (f == 0 or float(onsets_mat[f - 1, p]) < onset_thresh):
                    s_sec = min(duration_sec, start_f * frame_sec)
                    e_sec = min(duration_sec, f * frame_sec)
                    if e_sec > s_sec:
                        events.append({
                            "startSec": round(s_sec, 4),
                            "endSec": round(e_sec, 4),
                            "midi": midi,
                            "confidence": round(min(1.0, max(0.0, peak_conf)), 3),
                        })
                    start_f = f
                    peak_conf = max(val, ons)
                elif val < frame_thresh * 0.7:
                    if f - start_f >= min_frames:
                        s_sec = min(duration_sec, start_f * frame_sec)
                        e_sec = min(duration_sec, f * frame_sec)
                        if e_sec > s_sec:
                            events.append({
                                "startSec": round(s_sec, 4),
                                "endSec": round(e_sec, 4),
                                "midi": midi,
                                "confidence": round(min(1.0, max(0.0, peak_conf)), 3),
                            })
                    active = False
                    peak_conf = 0.0
                else:
                    if val > peak_conf:
                        peak_conf = val
        if active and n_frames - start_f >= min_frames:
            s_sec = min(duration_sec, start_f * frame_sec)
            e_sec = min(duration_sec, n_frames * frame_sec)
            if e_sec > s_sec:
                events.append({
                    "startSec": round(s_sec, 4),
                    "endSec": round(e_sec, 4),
                    "midi": midi,
                    "confidence": round(min(1.0, max(0.0, peak_conf)), 3),
                })

    events.sort(key=lambda e: (e["startSec"], -e["midi"]))
    return {"notes": events, "durationSec": round(duration_sec, 3)}


def main() -> None:
    # Read raw bytes and decode strictly as UTF-8 so Windows cp936/gbk locale never corrupts paths
    for raw_line in sys.stdin.buffer:
        req_id = None
        try:
            line = raw_line.decode("utf-8").strip()
            if not line:
                continue
            req = json.loads(line)
            req_id = req.get("id")
            op = req.get("op")
            if op == "probe":
                providers = list(ort.get_available_providers()) if ort is not None else []
                _emit({
                    "id": req_id,
                    "ok": True,
                    "hasOnnxRuntime": ort is not None,
                    "hasNumpy": np is not None,
                    "hasScipy": sp_signal is not None,
                    "hasSoundfile": sf is not None,
                    "providers": providers,
                })
            elif op == "separate":
                res = _handle_separate(req)
                _emit({"id": req_id, "ok": True, **res})
            elif op == "transcribe_basic_pitch":
                res = _handle_transcribe_basic_pitch(req)
                _emit({"id": req_id, "ok": True, **res})
            elif op == "shutdown":
                _emit({"id": req_id, "ok": True})
                break
            else:
                _emit({"id": req_id, "ok": False, "error": f"unknown op: {op}"})
        except Exception as ex:
            _emit({
                "id": req_id,
                "ok": False,
                "error": str(ex),
                "trace": traceback.format_exc()[-600:],
            })


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""
Tymp Studio OpenVPI DiffSinger ONNX Singing Voice Synthesis Worker (Apache-2.0)

Self-contained NDJSON stdio worker managed by Go `internal/svs`:
  - Zero GPL dependencies (uses onnxruntime [MIT], numpy [BSD-3], pypinyin [MIT], PyYAML [MIT])
  - Supports OpenUtau / OpenVPI DiffSinger ONNX voicebanks (e.g. CHiAKi, Qixuan, custom imports)
  - Honors Pillar 2c inline/sidecar pronunciation overrides (`ruby`: pinyin, `yue:`, `ja:`, `p:...`)
  - Loads ONNX sessions lazily per voicebank and writes atomic 16-bit PCM WAV output
"""
from __future__ import annotations

import json
import math
import os
import re
import struct
import sys
import tempfile
import traceback
import wave
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

try:
    import numpy as np  # type: ignore
except Exception:
    np = None  # type: ignore

try:
    import onnxruntime as ort  # type: ignore
except Exception:
    ort = None  # type: ignore

try:
    import yaml  # type: ignore
except Exception:
    yaml = None  # type: ignore

try:
    from pypinyin import Style, lazy_pinyin  # type: ignore
except Exception:
    lazy_pinyin = None  # type: ignore
    Style = None  # type: ignore


# Built-in Mandarin pinyin -> OpenVPI / OpenUtau phoneme fallback split (initial + final)
PINYIN_INITIALS = [
    "zh", "ch", "sh", "b", "p", "m", "f", "d", "t", "n", "l",
    "g", "k", "h", "j", "q", "x", "r", "z", "c", "s", "y", "w",
]

TONE_STRIP_TABLE = str.maketrans({
    "ā": "a", "á": "a", "ǎ": "a", "à": "a",
    "ē": "e", "é": "e", "ě": "e", "è": "e",
    "ī": "i", "í": "i", "ǐ": "i", "ì": "i",
    "ō": "o", "ó": "o", "ǒ": "o", "ò": "o",
    "ū": "u", "ú": "u", "ǔ": "u", "ù": "u",
    "ǖ": "v", "ǘ": "v", "ǚ": "v", "ǜ": "v", "ü": "v",
})


def normalize_pinyin_syllable(raw: str) -> str:
    s = raw.strip().lower().translate(TONE_STRIP_TABLE)
    s = re.sub(r"[1-5]", "", s)
    s = re.sub(r"[^a-zv]", "", s)
    return s


def split_pinyin_phones(syl: str) -> List[str]:
    s = normalize_pinyin_syllable(syl)
    if not s:
        return ["a"]
    for ini in PINYIN_INITIALS:
        if s.startswith(ini) and len(s) > len(ini):
            fin = s[len(ini):]
            if ini in ("j", "q", "x", "y") and fin.startswith("u"):
                fin = "v" + fin[1:]
            return [ini, fin]
    return [s]


def load_yaml_safe(path: Path) -> Dict[str, Any]:
    if not path.is_file():
        return {}
    text = path.read_text(encoding="utf-8", errors="ignore")
    if yaml is not None:
        try:
            data = yaml.safe_load(text)
            return data if isinstance(data, dict) else {}
        except Exception:
            pass
    # Minimal fallback parser for simple key: value YAML lines
    out: Dict[str, Any] = {}
    for line in text.splitlines():
        line = line.split("#", 1)[0].strip()
        if ":" not in line:
            continue
        k, v = line.split(":", 1)
        k = k.strip()
        v = v.strip().strip("'\"")
        if re.fullmatch(r"-?\d+", v):
            out[k] = int(v)
        elif re.fullmatch(r"-?\d+\.\d+", v):
            out[k] = float(v)
        else:
            out[k] = v
    return out


def find_voicebank_root(base: Path) -> Path:
    """Finds the directory containing dsconfig.yaml or acoustic.onnx (handles 1-level zip wrappers)."""
    if (base / "dsconfig.yaml").is_file() or (base / "acoustic.onnx").is_file():
        return base
    for sub in sorted(base.rglob("dsconfig.yaml")):
        return sub.parent
    for sub in sorted(base.rglob("acoustic.onnx")):
        return sub.parent
    return base


def inspect_voicebank(vb_dir: Path) -> Dict[str, Any]:
    root = find_voicebank_root(vb_dir)
    cfg = load_yaml_safe(root / "dsconfig.yaml")
    acoustic_rel = str(cfg.get("acoustic") or "acoustic.onnx")
    acoustic_path = (root / acoustic_rel) if (root / acoustic_rel).is_file() else None
    if acoustic_path is None:
        cands = list(root.glob("*.onnx")) + list(root.glob("**/*acoustic*.onnx"))
        acoustic_path = cands[0] if cands else None

    vocoder_path: Optional[Path] = None
    voc_cfg = str(cfg.get("vocoder") or "")
    for cand in [
        root / voc_cfg if voc_cfg else None,
        root / "vocoder" / "model.onnx",
        root / "vocoder.onnx",
        root / "nsf_hifigan.onnx",
    ]:
        if cand is not None and cand.is_file():
            vocoder_path = cand
            break
    if vocoder_path is None:
        for cand in root.rglob("*.onnx"):
            rel_low = str(cand.relative_to(root)).replace("\\", "/").lower()
            if "vocoder" in rel_low or "hifigan" in rel_low or "nsf" in rel_low:
                vocoder_path = cand
                break

    phonemes_path: Optional[Path] = None
    ph_cfg = str(cfg.get("phonemes") or "")
    for cand in [
        root / ph_cfg if ph_cfg else None,
        root / "phonemes.json",
        root / "phonemes.txt",
    ]:
        if cand is not None and cand.is_file():
            phonemes_path = cand
            break

    dict_files = [str(p) for p in root.rglob("*.txt") if "dict" in p.name.lower() or "dictionary" in str(p.parent).lower()]
    sample_rate = int(cfg.get("sample_rate") or 44100)
    hop_size = int(cfg.get("hop_size") or 512)
    return {
        "root": str(root),
        "hasConfig": (root / "dsconfig.yaml").is_file(),
        "hasAcoustic": acoustic_path is not None,
        "acousticPath": str(acoustic_path) if acoustic_path else "",
        "hasVocoder": vocoder_path is not None,
        "vocoderPath": str(vocoder_path) if vocoder_path else "",
        "phonemesPath": str(phonemes_path) if phonemes_path else "",
        "dictCount": len(dict_files),
        "sampleRate": sample_rate,
        "hopSize": hop_size,
        "ready": acoustic_path is not None and vocoder_path is not None,
    }


class VoicebankRuntime:
    def __init__(self, vb_dir: Path):
        self.meta = inspect_voicebank(vb_dir)
        self.root = Path(self.meta["root"])
        self.sample_rate: int = self.meta["sampleRate"]
        self.hop_size: int = self.meta["hopSize"]
        self.phoneme_to_id: Dict[str, int] = {}
        self.word_dict: Dict[str, List[str]] = {}
        self._load_phonemes()
        self._load_dictionaries()

        if ort is None or np is None:
            raise RuntimeError("missing_runtime: Python 环境未安装 onnxruntime 或 numpy（请运行 pip install -r svs_worker/requirements.txt）")
        if not self.meta["acousticPath"]:
            raise RuntimeError("missing_model: 声库目录缺少 acoustic.onnx 声学模型")
        if not self.meta["vocoderPath"]:
            raise RuntimeError("missing_model: 声库目录缺少 NSF-HiFiGAN vocoder ONNX 模型")

        sess_opts = ort.SessionOptions()
        sess_opts.intra_op_num_threads = max(1, min(4, os.cpu_count() or 2))
        sess_opts.inter_op_num_threads = 1
        providers = ["CPUExecutionProvider"]
        avail = ort.get_available_providers()
        if "DmlExecutionProvider" in avail:
            providers = ["DmlExecutionProvider", "CPUExecutionProvider"]

        self.acoustic = ort.InferenceSession(self.meta["acousticPath"], sess_options=sess_opts, providers=providers)
        self.vocoder = ort.InferenceSession(self.meta["vocoderPath"], sess_options=sess_opts, providers=providers)

    def _load_phonemes(self) -> None:
        p = Path(self.meta["phonemesPath"]) if self.meta["phonemesPath"] else None
        if p and p.is_file():
            if p.suffix.lower() == ".json":
                data = json.loads(p.read_text(encoding="utf-8", errors="ignore"))
                if isinstance(data, dict):
                    for k, v in data.items():
                        if isinstance(v, int):
                            self.phoneme_to_id[str(k)] = v
                elif isinstance(data, list):
                    for idx, k in enumerate(data):
                        self.phoneme_to_id[str(k)] = idx
            else:
                for idx, line in enumerate(p.read_text(encoding="utf-8", errors="ignore").splitlines()):
                    ph = line.strip()
                    if ph:
                        self.phoneme_to_id[ph] = idx
        if "SP" not in self.phoneme_to_id:
            self.phoneme_to_id.setdefault("SP", 0)
        if "AP" not in self.phoneme_to_id:
            self.phoneme_to_id.setdefault("AP", self.phoneme_to_id.get("SP", 0))

    def _load_dictionaries(self) -> None:
        for p in self.root.rglob("*.txt"):
            nm = p.name.lower()
            if "dict" not in nm and "dictionary" not in str(p.parent).lower():
                continue
            try:
                for line in p.read_text(encoding="utf-8", errors="ignore").splitlines():
                    line = line.strip()
                    if not line or line.startswith("#"):
                        continue
                    parts = line.split("\t") if "\t" in line else line.split(None, 1)
                    if len(parts) < 2:
                        continue
                    word = parts[0].strip().lower()
                    phones = parts[1].strip().split()
                    if word and phones and word not in self.word_dict:
                        self.word_dict[word] = phones
            except Exception:
                continue

    def lookup_phoneme_id(self, ph: str) -> int:
        if ph in self.phoneme_to_id:
            return self.phoneme_to_id[ph]
        for pref in ("zh/", "mandarin/", "cmn/", "ja/", "en/", "yue/"):
            if (pref + ph) in self.phoneme_to_id:
                return self.phoneme_to_id[pref + ph]
        if ph.lower() in self.phoneme_to_id:
            return self.phoneme_to_id[ph.lower()]
        for fallback in ("a", "zh/a", "AP", "SP"):
            if fallback in self.phoneme_to_id:
                return self.phoneme_to_id[fallback]
        return 0

    def note_to_phones(self, lyric: str, ruby: str, lang: str) -> List[str]:
        rb = (ruby or "").strip()
        if rb.startswith("p:"):
            toks = rb[2:].strip().split()
            if toks:
                return toks
        if rb:
            # Strip optional language prefix e.g. `yue:fut3` or `ja:sa`
            if ":" in rb:
                _, rb_body = rb.split(":", 1)
            else:
                rb_body = rb
            norm = normalize_pinyin_syllable(rb_body)
            if norm in self.word_dict:
                return self.word_dict[norm]
            if rb_body.lower() in self.word_dict:
                return self.word_dict[rb_body.lower()]
            return split_pinyin_phones(rb_body)

        clean = re.sub(r"[\s,.;:!?()\[\]{}'\"，。、？！：；（）【】「」『』《》…—～·]+", "", lyric or "")
        if not clean or clean == "-":
            return []
        low = clean.lower()
        if low in self.word_dict:
            return self.word_dict[low]
        if lazy_pinyin is not None and any("\u4e00" <= ch <= "\u9fff" for ch in clean):
            pinyins = lazy_pinyin(clean, style=Style.NORMAL, errors="ignore")
            if pinyins:
                py = normalize_pinyin_syllable(pinyins[0])
                if py in self.word_dict:
                    return self.word_dict[py]
                return split_pinyin_phones(py)
        return split_pinyin_phones(low)

    def render_phrase(self, notes: List[Dict[str, Any]], lang: str, out_wav: Path) -> Dict[str, Any]:
        assert np is not None
        if not notes:
            raise ValueError("empty phrase notes")

        frame_sec = self.hop_size / float(self.sample_rate)
        t0 = min(float(n.get("startSec", 0.0)) for n in notes)
        t_end = max(float(n.get("startSec", 0.0)) + max(0.05, float(n.get("durSec", 0.25))) for n in notes)
        pad_pre = 0.06
        pad_post = 0.14
        total_sec = max(0.25, (t_end - t0) + pad_pre + pad_post)
        total_frames = max(8, int(round(total_sec / frame_sec)))

        tokens_list: List[int] = []
        durs_list: List[int] = []
        f0 = np.zeros((total_frames,), dtype=np.float32)

        def midi_to_hz(m: float) -> float:
            return 440.0 * (2.0 ** ((m - 69.0) / 12.0))

        sp_id = self.lookup_phoneme_id("SP")
        cursor_frame = 0
        last_vowel_id = self.lookup_phoneme_id("a")

        ordered = sorted(notes, key=lambda x: float(x.get("startSec", 0.0)))
        for n in ordered:
            s_sec = float(n.get("startSec", 0.0)) - t0 + pad_pre
            d_sec = max(0.05, float(n.get("durSec", 0.25)))
            f_start = max(cursor_frame, min(total_frames - 1, int(round(s_sec / frame_sec))))
            f_end = max(f_start + 1, min(total_frames, int(round((s_sec + d_sec) / frame_sec))))
            if f_start > cursor_frame:
                tokens_list.append(sp_id)
                durs_list.append(f_start - cursor_frame)

            midi = float(n.get("midi", 60))
            hz = midi_to_hz(midi)
            n_frames = f_end - f_start
            # Gentle singing vibrato on notes >= 0.32s
            t_arr = np.arange(n_frames, dtype=np.float32) * frame_sec
            if d_sec >= 0.32:
                env = np.clip((t_arr - 0.12) / 0.18, 0.0, 1.0)
                vib = 1.0 + 0.0085 * env * np.sin(2.0 * math.pi * 5.4 * t_arr)
                f0[f_start:f_end] = hz * vib
            else:
                f0[f_start:f_end] = hz

            phones = self.note_to_phones(str(n.get("lyric", "")), str(n.get("ruby", "")), lang)
            if not phones:
                tokens_list.append(last_vowel_id)
                durs_list.append(n_frames)
            elif len(phones) == 1 or n_frames <= 3:
                pid = self.lookup_phoneme_id(phones[-1])
                last_vowel_id = pid
                tokens_list.append(pid)
                durs_list.append(n_frames)
            else:
                cons_frames = max(1, min(int(round(0.085 / frame_sec)), n_frames // 3))
                vow_frames = max(1, n_frames - cons_frames)
                c_id = self.lookup_phoneme_id(phones[0])
                v_id = self.lookup_phoneme_id(phones[-1])
                last_vowel_id = v_id
                tokens_list.append(c_id)
                durs_list.append(cons_frames)
                tokens_list.append(v_id)
                durs_list.append(vow_frames)
            cursor_frame = f_end

        if cursor_frame < total_frames:
            tokens_list.append(sp_id)
            durs_list.append(total_frames - cursor_frame)

        # Fill unvoiced f0 frames smoothly so NSF-HiFiGAN receives valid positive pitch
        voiced = np.where(f0 > 1.0)[0]
        if len(voiced) > 0:
            first_v = f0[voiced[0]]
            last_v = f0[voiced[-1]]
            f0 = np.interp(np.arange(total_frames), voiced, f0[voiced], left=first_v, right=last_v).astype(np.float32)
        else:
            f0[:] = 261.63

        tokens_arr = np.array([tokens_list], dtype=np.int64)
        durs_arr = np.array([durs_list], dtype=np.int64)
        f0_arr = f0[None, :].astype(np.float32)

        # Dynamically populate inputs expected by the loaded OpenVPI DiffSinger acoustic ONNX graph
        ac_inputs: Dict[str, Any] = {}
        for inp in self.acoustic.get_inputs():
            name = inp.name
            if name == "tokens":
                ac_inputs[name] = tokens_arr
            elif name == "durations":
                ac_inputs[name] = durs_arr
            elif name == "f0":
                ac_inputs[name] = f0_arr
            elif name == "speedup":
                ac_inputs[name] = np.array(10, dtype=np.int64)
            elif name == "steps":
                ac_inputs[name] = np.array(10, dtype=np.int64)
            elif name == "depth":
                ac_inputs[name] = np.array(1.0, dtype=np.float32)
            elif name in ("gender", "velocity", "breathiness", "voicing", "tension", "energy", "mouth_opening"):
                ac_inputs[name] = np.zeros((1, total_frames), dtype=np.float32)
            elif name == "spk_embed":
                dim = inp.shape[-1] if isinstance(inp.shape[-1], int) else 256
                ac_inputs[name] = np.zeros((1, total_frames, dim), dtype=np.float32)

        mel = self.acoustic.run(None, ac_inputs)[0]
        if mel.ndim == 2:
            mel = mel[None, :, :]
        # Align vocoder frame count with mel output
        mel_frames = mel.shape[1]
        if mel_frames != f0_arr.shape[1]:
            if f0_arr.shape[1] > mel_frames:
                f0_voc = f0_arr[:, :mel_frames]
            else:
                pad_n = mel_frames - f0_arr.shape[1]
                f0_voc = np.pad(f0_arr, ((0, 0), (0, pad_n)), mode="edge")
        else:
            f0_voc = f0_arr

        voc_inputs: Dict[str, Any] = {}
        for inp in self.vocoder.get_inputs():
            if inp.name == "mel":
                voc_inputs[inp.name] = mel.astype(np.float32)
            elif inp.name == "f0":
                voc_inputs[inp.name] = f0_voc.astype(np.float32)

        wav_out = self.vocoder.run(None, voc_inputs)[0]
        pcm_f = np.squeeze(wav_out).astype(np.float32)
        peak = float(np.max(np.abs(pcm_f))) if pcm_f.size > 0 else 0.0
        if peak > 0.98:
            pcm_f = pcm_f * (0.95 / peak)
        pcm16 = np.clip(pcm_f * 32767.0, -32768.0, 32767.0).astype("<i2")

        out_wav.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_path = tempfile.mkstemp(prefix=".svs_", suffix=".wav", dir=str(out_wav.parent))
        os.close(fd)
        try:
            with wave.open(tmp_path, "wb") as wf:
                wf.setnchannels(1)
                wf.setsampwidth(2)
                wf.setframerate(self.sample_rate)
                wf.writeframes(pcm16.tobytes())
            os.replace(tmp_path, str(out_wav))
        finally:
            if os.path.exists(tmp_path):
                try:
                    os.remove(tmp_path)
                except OSError:
                    pass

        return {
            "sampleRate": self.sample_rate,
            "frames": int(pcm16.size),
            "durationSec": round(float(pcm16.size) / float(self.sample_rate), 4),
            "padPreSec": pad_pre,
        }


def main() -> int:
    cache: Dict[str, VoicebankRuntime] = {}
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        req_id = ""
        try:
            req = json.loads(line)
            req_id = str(req.get("id", ""))
            cmd = str(req.get("cmd", ""))
            if cmd == "ping":
                resp = {
                    "id": req_id,
                    "ok": True,
                    "onnxruntime": ort is not None,
                    "numpy": np is not None,
                    "pypinyin": lazy_pinyin is not None,
                    "yaml": yaml is not None,
                    "providers": ort.get_available_providers() if ort is not None else [],
                }
            elif cmd == "inspect_voicebank":
                vb_dir = Path(str(req.get("voicebankDir", "")))
                resp = {"id": req_id, "ok": True, "info": inspect_voicebank(vb_dir)}
            elif cmd == "render_phrase":
                vb_key = str(Path(str(req.get("voicebankDir", ""))).resolve())
                rt = cache.get(vb_key)
                if rt is None:
                    # Keep max 1 voicebank loaded in RAM at once (safe on 3.6 GiB VPS!)
                    cache.clear()
                    rt = VoicebankRuntime(Path(vb_key))
                    cache[vb_key] = rt
                info = rt.render_phrase(
                    notes=list(req.get("notes") or []),
                    lang=str(req.get("lang") or "mandarin"),
                    out_wav=Path(str(req.get("outWav", ""))),
                )
                resp = {"id": req_id, "ok": True, "result": info}
            elif cmd == "unload":
                cache.clear()
                resp = {"id": req_id, "ok": True}
            else:
                resp = {"id": req_id, "ok": False, "error": f"unknown cmd: {cmd}"}
        except Exception as ex:
            sys.stderr.write(traceback.format_exc() + "\n")
            sys.stderr.flush()
            resp = {"id": req_id, "ok": False, "error": str(ex)}
        sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

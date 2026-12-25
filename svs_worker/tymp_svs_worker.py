#!/usr/bin/env python3
"""
Tymp Studio OpenVPI DiffSinger ONNX Singing Voice Synthesis Worker (Apache-2.0)

Self-contained NDJSON stdio worker managed by Go `internal/svs`:
  - Zero GPL dependencies (uses onnxruntime [MIT], numpy [BSD-3], pypinyin [MIT], PyYAML [MIT])
  - Dedicated protocol fd (redirects fd 1 -> stderr so native ONNX prints never corrupt NDJSON)
  - Supports real OpenUtau / OpenVPI DiffSinger ONNX voicebanks (CHiAKi, Qixuan, multi-module
    dsmain/dsvocoder/dsvariance, multilingual `languages` tensor, `.emb` speaker embeddings,
    `dsdict*.yaml`, `mel_base` e<->10 conversion, rank-0/rank-1 & int64/float32 `depth`)
  - Honors Pillar 2c inline/sidecar pronunciation overrides (`ruby`: pinyin, `yue:`, `ja:`, `p:...`)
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

# Isolate protocol stdout BEFORE importing onnxruntime/numpy so C++ native stdout logs go to stderr
_PROTO_FD = os.dup(1)
os.dup2(2, 1)
_PROTO_OUT = os.fdopen(_PROTO_FD, "w", encoding="utf-8", buffering=1)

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


MAX_PHRASE_FRAMES = 4096
MAX_PHRASE_NOTES = 256
MAX_NOTE_DUR_SEC = 20.0
MAX_PHRASE_SPAN_SEC = 30.0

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

LANG_PREFIX_MAP = {
    "mandarin": ("zh", "cmn", "mandarin"),
    "zh": ("zh", "cmn", "mandarin"),
    "cmn": ("zh", "cmn", "mandarin"),
    "cantonese": ("yue", "cantonese", "zh"),
    "yue": ("yue", "cantonese", "zh"),
    "japanese": ("ja", "jp", "jpn"),
    "ja": ("ja", "jp", "jpn"),
    "jp": ("ja", "jp", "jpn"),
    "english": ("en", "eng"),
    "en": ("en", "eng"),
    "korean": ("ko", "kor", "kr"),
    "ko": ("ko", "kor", "kr"),
}

_JYUTPING_BIN_CACHE: Optional[Tuple[List[str], List[int]]] = None


def _load_jyutping_bin() -> Optional[Tuple[List[str], List[int]]]:
    global _JYUTPING_BIN_CACHE
    if _JYUTPING_BIN_CACHE is not None:
        return _JYUTPING_BIN_CACHE
    base = Path(__file__).resolve().parent
    cands = [
        base / "hanzi_jyutping.bin",
        base.parent / "frontend" / "public" / "svs" / "hanzi_jyutping.bin",
        base.parent / "frontend" / "dist" / "svs" / "hanzi_jyutping.bin",
    ]
    cand = next((p for p in cands if p.is_file()), None)
    if cand is None:
        return None
    try:
        raw = cand.read_bytes()
        if len(raw) < 10 or raw[:4] != b"TYJP":
            return None
        n_syl, pool_len = struct.unpack_from("<HI", raw, 4)
        idx_base = 10 + pool_len
        if len(raw) < idx_base + 20992 * 2:
            return None
        pool = raw[10 : 10 + pool_len].decode("utf-8", errors="ignore").split("\0")[:n_syl]
        indices = list(struct.unpack_from("<20992H", raw, idx_base))
        _JYUTPING_BIN_CACHE = (pool, indices)
        return _JYUTPING_BIN_CACHE
    except Exception:
        return None


def lookup_cantonese_char(ch: str) -> str:
    cp = ord(ch)
    if 0x4E00 <= cp < 0xA000:
        tbl = _load_jyutping_bin()
        if tbl is not None:
            pool, indices = tbl
            idx = indices[cp - 0x4E00]
            if idx < len(pool):
                return pool[idx]
    return ""


_YUE_ONSETS = ("ng", "gw", "kw", "b", "p", "m", "f", "d", "t", "n", "l", "g", "k", "h", "z", "c", "s", "j", "w")
_JA_DIGRAPHS = {
    "きゃ": ["ky", "a"], "きゅ": ["ky", "u"], "きょ": ["ky", "o"],
    "しゃ": ["sh", "a"], "しゅ": ["sh", "u"], "しょ": ["sh", "o"], "しぇ": ["sh", "e"],
    "ちゃ": ["ch", "a"], "ちゅ": ["ch", "u"], "ちょ": ["ch", "o"], "ちぇ": ["ch", "e"],
    "にゃ": ["ny", "a"], "にゅ": ["ny", "u"], "にょ": ["ny", "o"],
    "ひゃ": ["hy", "a"], "ひゅ": ["hy", "u"], "ひょ": ["hy", "o"],
    "みゃ": ["my", "a"], "みゅ": ["my", "u"], "みょ": ["my", "o"],
    "りゃ": ["ry", "a"], "りゅ": ["ry", "u"], "りょ": ["ry", "o"],
    "ぎゃ": ["gy", "a"], "ぎゅ": ["gy", "u"], "ぎょ": ["gy", "o"],
    "じゃ": ["j", "a"], "じゅ": ["j", "u"], "じょ": ["j", "o"], "じぇ": ["j", "e"],
    "びゃ": ["by", "a"], "びゅ": ["by", "u"], "びょ": ["by", "o"],
    "ぴゃ": ["py", "a"], "ぴゅ": ["py", "u"], "ぴょ": ["py", "o"],
    "ふぁ": ["f", "a"], "ふぃ": ["f", "i"], "ふぇ": ["f", "e"], "ふぉ": ["f", "o"],
    "てぃ": ["t", "i"], "でぃ": ["d", "i"],
}
_JA_SINGLE = {
    "あ": ["a"], "い": ["i"], "う": ["u"], "え": ["e"], "お": ["o"],
    "か": ["k", "a"], "き": ["k", "i"], "く": ["k", "u"], "け": ["k", "e"], "こ": ["k", "o"],
    "さ": ["s", "a"], "し": ["sh", "i"], "す": ["s", "u"], "せ": ["s", "e"], "そ": ["s", "o"],
    "た": ["t", "a"], "ち": ["ch", "i"], "つ": ["ts", "u"], "て": ["t", "e"], "と": ["t", "o"],
    "な": ["n", "a"], "に": ["n", "i"], "ぬ": ["n", "u"], "ね": ["n", "e"], "の": ["n", "o"],
    "は": ["h", "a"], "ひ": ["h", "i"], "ふ": ["f", "u"], "へ": ["h", "e"], "ほ": ["h", "o"],
    "ま": ["m", "a"], "み": ["m", "i"], "む": ["m", "u"], "め": ["m", "e"], "も": ["m", "o"],
    "や": ["y", "a"], "ゆ": ["y", "u"], "よ": ["y", "o"],
    "ら": ["r", "a"], "り": ["r", "i"], "る": ["r", "u"], "れ": ["r", "e"], "ろ": ["r", "o"],
    "わ": ["w", "a"], "を": ["o"], "ん": ["N"], "っ": ["cl"],
    "が": ["g", "a"], "ぎ": ["g", "i"], "ぐ": ["g", "u"], "げ": ["g", "e"], "ご": ["g", "o"],
    "ざ": ["z", "a"], "じ": ["j", "i"], "ず": ["z", "u"], "ぜ": ["z", "e"], "ぞ": ["z", "o"],
    "だ": ["d", "a"], "ぢ": ["j", "i"], "づ": ["z", "u"], "で": ["d", "e"], "ど": ["d", "o"],
    "ば": ["b", "a"], "び": ["b", "i"], "ぶ": ["b", "u"], "べ": ["b", "e"], "ぼ": ["b", "o"],
    "ぱ": ["p", "a"], "ぴ": ["p", "i"], "ぷ": ["p", "u"], "ぺ": ["p", "e"], "ぽ": ["p", "o"],
}
_KO_ONSETS = ["g", "kk", "n", "d", "tt", "r", "m", "b", "pp", "s", "ss", "", "j", "jj", "ch", "k", "t", "p", "h"]
_KO_VOWELS = ["a", "ae", "ya", "yae", "eo", "e", "yeo", "ye", "o", "wa", "wae", "oe", "yo", "u", "wo", "we", "wi", "yu", "eu", "ui", "i"]
_KO_CODAS = ["", "k", "k", "k", "n", "n", "n", "t", "l", "l", "l", "l", "l", "l", "l", "l", "m", "p", "p", "t", "t", "ng", "t", "t", "k", "t", "p", "t"]
_EN_LEX = {
    "a": ["ah"], "i": ["ay"], "the": ["dh", "ah"], "to": ["t", "uw"], "you": ["y", "uw"],
    "me": ["m", "iy"], "my": ["m", "ay"], "we": ["w", "iy"], "love": ["l", "ah", "v"],
    "heart": ["hh", "aa", "r", "t"], "night": ["n", "ay", "t"], "light": ["l", "ay", "t"],
    "sky": ["s", "k", "ay"], "fly": ["f", "l", "ay"], "dream": ["d", "r", "iy", "m"],
    "rain": ["r", "ey", "n"], "wind": ["w", "ih", "n", "d"], "star": ["s", "t", "aa", "r"],
    "world": ["w", "er", "l", "d"], "song": ["s", "ao", "ng"], "sing": ["s", "ih", "ng"],
    "home": ["hh", "ow", "m"], "stay": ["s", "t", "ey"], "away": ["ah", "w", "ey"],
    "time": ["t", "ay", "m"], "eyes": ["ay", "z"], "fire": ["f", "ay", "er"],
    "free": ["f", "r", "iy"], "forever": ["f", "er", "eh", "v", "er"],
}


def _detect_lang(lyric: str, ruby: str, req_lang: str, default_hanzi: str = "mandarin") -> str:
    rb = (ruby or "").strip()
    if ":" in rb:
        pref = rb.split(":", 1)[0].strip().lower()
        if pref and pref != "p":
            return {"zh": "mandarin", "cmn": "mandarin", "yue": "cantonese", "ja": "japanese", "jp": "japanese", "en": "english", "ko": "korean"}.get(pref, pref)
    rl = (req_lang or "auto").strip().lower()
    if rl not in ("", "auto"):
        return {"zh": "mandarin", "cmn": "mandarin", "yue": "cantonese", "ja": "japanese", "jp": "japanese", "en": "english", "ko": "korean"}.get(rl, rl)
    sample = rb or (lyric or "").strip()
    if any("\u3040" <= c <= "\u30ff" for c in sample):
        return "japanese"
    if any("\uac00" <= c <= "\ud7af" for c in sample):
        return "korean"
    if any("\u4e00" <= c <= "\u9fff" for c in sample):
        return default_hanzi
    if re.match(r"^[A-Za-z][A-Za-z'\-]*$", sample):
        return "english"
    return default_hanzi


def split_cantonese_phones(jp: str) -> List[str]:
    s = re.sub(r"[^a-z]", "", re.sub(r"[1-6]", "", (jp or "").strip().lower()))
    if not s:
        return ["a"]
    if s in ("m", "ng"):
        return [s]
    for on in _YUE_ONSETS:
        if s.startswith(on) and len(s) > len(on):
            return [on, s[len(on):]]
    return [s]


def japanese_to_phones(raw: str) -> List[str]:
    hira = "".join(chr(ord(c) - 0x60) if 0x30A1 <= ord(c) <= 0x30F6 else c for c in (raw or "").strip())
    if any("\u3040" <= c <= "\u309f" or c == "ー" for c in hira):
        out: List[str] = []
        i = 0
        while i < len(hira):
            if i + 1 < len(hira) and hira[i : i + 2] in _JA_DIGRAPHS:
                out.extend(_JA_DIGRAPHS[hira[i : i + 2]])
                i += 2
                continue
            ch = hira[i]
            if ch == "ー":
                for p in reversed(out):
                    if p in ("a", "i", "u", "e", "o"):
                        out.append(p)
                        break
            elif ch in _JA_SINGLE:
                out.extend(_JA_SINGLE[ch])
            i += 1
        return out or ["a"]
    low = re.sub(r"[^a-z]", "", hira.lower())
    if not low:
        return ["a"]
    if low == "n":
        return ["N"]
    # Romaji Japanese tokenizer (matches TS multiLangPhonemizer.ts)
    out_r: List[str] = []
    i = 0
    onsets = ("sh", "ch", "ts", "ky", "gy", "ny", "hy", "by", "py", "my", "ry", "k", "g", "s", "z", "t", "d", "n", "h", "b", "p", "m", "y", "r", "w", "f", "j")
    while i < len(low):
        rest = low[i:]
        if rest[0] in "aiueo":
            out_r.append(rest[0]); i += 1; continue
        if rest[0] == "n" and (i + 1 == len(low) or low[i + 1] not in "aiueoy"):
            out_r.append("N"); i += 1; continue
        matched = False
        for on in onsets:
            if rest.startswith(on):
                out_r.append(on); i += len(on); matched = True; break
        if not matched:
            i += 1
    return out_r or ["a"]


def english_to_phones(raw: str) -> List[str]:
    bare = re.sub(r"[^a-z]", "", (raw or "").strip().lower())
    if not bare:
        return ["aa"]
    if bare in _EN_LEX:
        return list(_EN_LEX[bare])
    out: List[str] = []
    i = 0
    vmap = {"a": "ae", "e": "eh", "i": "ih", "o": "aa", "u": "ah", "b": "b", "c": "k", "d": "d", "f": "f", "g": "g", "h": "hh", "j": "jh", "k": "k", "l": "l", "m": "m", "n": "n", "p": "p", "q": "k", "r": "r", "s": "s", "t": "t", "v": "v", "w": "w", "x": "k", "y": "iy", "z": "z"}
    while i < len(bare):
        rest = bare[i:]
        if rest.startswith("ch"): out.append("ch"); i += 2; continue
        if rest.startswith("sh"): out.append("sh"); i += 2; continue
        if rest.startswith("th"): out.append("th"); i += 2; continue
        if rest.startswith("ng"): out.append("ng"); i += 2; continue
        if rest.startswith(("ee", "ea")): out.append("iy"); i += 2; continue
        if rest.startswith("oo"): out.append("uw"); i += 2; continue
        if rest.startswith(("ou", "ow")): out.append("aw"); i += 2; continue
        if bare[i] == "y" and i == 0: out.append("y"); i += 1; continue
        if bare[i] == "e" and i == len(bare) - 1 and len(out) >= 2: i += 1; continue
        if bare[i] in vmap: out.append(vmap[bare[i]])
        i += 1
    return out or ["aa"]


def korean_to_phones(raw: str) -> List[str]:
    out: List[str] = []
    for ch in (raw or "").strip():
        cp = ord(ch)
        if 0xAC00 <= cp <= 0xD7A3:
            idx = cp - 0xAC00
            on = _KO_ONSETS[idx // 588]
            vw = _KO_VOWELS[(idx % 588) // 28]
            cd = _KO_CODAS[idx % 28]
            if on: out.append(on)
            out.append(vw)
            if cd: out.append(cd)
    return out or ["a"]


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
    out: Dict[str, Any] = {}
    for line in text.splitlines():
        line = line.split("#", 1)[0].strip()
        if ":" not in line:
            continue
        k, v = line.split(":", 1)
        k = k.strip()
        v = v.strip().strip("'\"")
        if v.lower() in ("true", "false"):
            out[k] = v.lower() == "true"
        elif re.fullmatch(r"-?\d+", v):
            out[k] = int(v)
        elif re.fullmatch(r"-?\d+\.\d+", v):
            out[k] = float(v)
        else:
            out[k] = v
    return out


def _is_non_acoustic_onnx(rel_low: str) -> bool:
    for kw in ("vocoder", "hifigan", "nsf", "dur", "pitch", "variance", "linguistic", "f0", "spk"):
        if kw in rel_low:
            return True
    return False


def find_voicebank_root(base: Path) -> Path:
    """
    Finds the acoustic dsconfig.yaml root directory (preferring root or dsmain/ containing
    an `acoustic` key over alphabetical `dsdur/dsconfig.yaml`).
    """
    root_cfg = base / "dsconfig.yaml"
    if root_cfg.is_file():
        cfg = load_yaml_safe(root_cfg)
        if cfg.get("acoustic") or (base / "acoustic.onnx").is_file():
            return base
    # Prefer dsconfig.yaml that declares `acoustic` or resides in `dsmain`
    all_cfgs = sorted(base.rglob("dsconfig.yaml"))
    for p in all_cfgs:
        cfg = load_yaml_safe(p)
        if cfg.get("acoustic"):
            return p.parent
    for p in all_cfgs:
        if "dsmain" in str(p.parent).replace("\\", "/").lower():
            return p.parent
    if all_cfgs:
        return all_cfgs[0].parent
    for sub in sorted(base.rglob("*acoustic*.onnx")):
        return sub.parent
    return base


def _find_vocoder_info(root: Path, base: Path, cfg: Dict[str, Any]) -> Tuple[Optional[Path], str]:
    """Returns (vocoder_onnx_path, vocoder_mel_base ['e'|'10'])."""
    voc_mel_base = ""
    voc_cfg_str = str(cfg.get("vocoder") or "").strip()
    search_roots = [root, root.parent, base]
    # Check vocoder.yaml first (standard OpenUtau dsvocoder / vocoder layout)
    for sr in search_roots:
        for vy in sorted(sr.rglob("vocoder.yaml")):
            vcfg = load_yaml_safe(vy)
            mb = str(vcfg.get("mel_base") or "").strip().lower()
            if mb in ("e", "10"):
                voc_mel_base = mb
            mrel = str(vcfg.get("model") or "").strip()
            if mrel and (vy.parent / mrel).is_file():
                return vy.parent / mrel, voc_mel_base

    # Direct paths
    for cand in [
        root / voc_cfg_str if voc_cfg_str else None,
        root.parent / voc_cfg_str if voc_cfg_str else None,
        root / "vocoder" / "model.onnx",
        root / "dsvocoder" / "model.onnx",
        root.parent / "dsvocoder" / "model.onnx",
        root.parent / "vocoder" / "model.onnx",
        root / "vocoder.onnx",
        root / "nsf_hifigan.onnx",
    ]:
        if cand is not None and cand.is_file():
            return cand, voc_mel_base

    for sr in (root, base):
        for cand in sorted(sr.rglob("*.onnx")):
            rel_low = str(cand.relative_to(sr)).replace("\\", "/").lower()
            if "vocoder" in rel_low or "hifigan" in rel_low or "nsf" in rel_low:
                return cand, voc_mel_base
    return None, voc_mel_base


def inspect_voicebank(vb_dir: Path) -> Dict[str, Any]:
    root = find_voicebank_root(vb_dir)
    cfg = load_yaml_safe(root / "dsconfig.yaml")

    acoustic_rel = str(cfg.get("acoustic") or "acoustic.onnx").strip()
    acoustic_path = (root / acoustic_rel) if (root / acoustic_rel).is_file() else None
    if acoustic_path is None:
        for cand in sorted(root.rglob("*acoustic*.onnx")):
            if not _is_non_acoustic_onnx(str(cand.relative_to(root)).replace("\\", "/").lower()):
                acoustic_path = cand
                break
    if acoustic_path is None:
        for cand in sorted(vb_dir.rglob("*.onnx")):
            rel_low = str(cand.relative_to(vb_dir)).replace("\\", "/").lower()
            if not _is_non_acoustic_onnx(rel_low):
                acoustic_path = cand
                break

    vocoder_path, voc_mel_base = _find_vocoder_info(root, vb_dir, cfg)

    phonemes_path: Optional[Path] = None
    ph_cfg = str(cfg.get("phonemes") or "").strip()
    for cand in [
        root / ph_cfg if ph_cfg else None,
        root / "phonemes.json",
        root / "phonemes.txt",
        vb_dir / "phonemes.json",
        vb_dir / "phonemes.txt",
    ]:
        if cand is not None and cand.is_file():
            phonemes_path = cand
            break

    languages_path: Optional[Path] = None
    lang_cfg = str(cfg.get("languages") or "").strip()
    for cand in [
        root / lang_cfg if lang_cfg else None,
        root / "languages.json",
        vb_dir / "languages.json",
    ]:
        if cand is not None and cand.is_file():
            languages_path = cand
            break
    if languages_path is None:
        for cand in sorted(vb_dir.rglob("*languages*.json")):
            languages_path = cand
            break

    dict_files = [
        str(p)
        for p in vb_dir.rglob("*")
        if p.is_file()
        and (
            (p.suffix.lower() == ".txt" and ("dict" in p.name.lower() or "dictionary" in str(p.parent).lower()))
            or (p.suffix.lower() in (".yaml", ".yml") and "dsdict" in p.name.lower())
        )
    ]

    sample_rate = int(cfg.get("sample_rate") or 44100)
    hop_size = int(cfg.get("hop_size") or 512)
    ac_mel_base = str(cfg.get("mel_base") or "e").strip().lower()
    if ac_mel_base not in ("e", "10"):
        ac_mel_base = "e"
    if not voc_mel_base:
        voc_mel_base = ac_mel_base

    return {
        "root": str(root),
        "baseDir": str(vb_dir),
        "hasConfig": (root / "dsconfig.yaml").is_file(),
        "hasAcoustic": acoustic_path is not None,
        "acousticPath": str(acoustic_path) if acoustic_path else "",
        "hasVocoder": vocoder_path is not None,
        "vocoderPath": str(vocoder_path) if vocoder_path else "",
        "phonemesPath": str(phonemes_path) if phonemes_path else "",
        "languagesPath": str(languages_path) if languages_path else "",
        "dictCount": len(dict_files),
        "sampleRate": sample_rate,
        "hopSize": hop_size,
        "acousticMelBase": ac_mel_base,
        "vocoderMelBase": voc_mel_base,
        "maxDepth": float(cfg.get("max_depth") or 1.0),
        "useContinuousAccel": bool(cfg.get("use_continuous_acceleration", False)),
        "useVariableDepth": bool(cfg.get("use_variable_depth", False)),
        "ready": acoustic_path is not None and vocoder_path is not None,
    }


def _make_scalar_or_1d(inp: Any, val: float, default_int: bool = False) -> Any:
    """Matches ONNX input rank (0-D vs [1]) and dtype (int64 vs float32)."""
    assert np is not None
    itype = str(getattr(inp, "type", "")).lower()
    is_int = ("int" in itype) if itype else default_int
    dtype = np.int64 if is_int else np.float32
    v = int(round(val)) if is_int else float(val)
    shape = getattr(inp, "shape", None) or []
    if len(shape) >= 1:
        return np.array([v], dtype=dtype)
    return np.array(v, dtype=dtype)


class VoicebankRuntime:
    def __init__(self, vb_dir: Path):
        self.meta = inspect_voicebank(vb_dir)
        self.root = Path(self.meta["root"])
        self.base_dir = Path(self.meta["baseDir"])
        self.cfg = load_yaml_safe(self.root / "dsconfig.yaml")
        self.sample_rate: int = self.meta["sampleRate"]
        self.hop_size: int = self.meta["hopSize"]
        self.phoneme_to_id: Dict[str, int] = {}
        self.lang_to_id: Dict[str, int] = {}
        self.word_dict: Dict[str, List[str]] = {}
        self.spk_embed_vec: Optional[Any] = None
        self._load_phonemes()
        self._load_languages()
        self._load_dictionaries()
        self._load_speaker_embedding()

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

    def _load_languages(self) -> None:
        p = Path(self.meta["languagesPath"]) if self.meta["languagesPath"] else None
        if p and p.is_file():
            try:
                data = json.loads(p.read_text(encoding="utf-8", errors="ignore"))
                if isinstance(data, dict):
                    for k, v in data.items():
                        if isinstance(v, int):
                            self.lang_to_id[str(k).lower()] = v
                elif isinstance(data, list):
                    for idx, k in enumerate(data):
                        self.lang_to_id[str(k).lower()] = idx
            except Exception:
                pass

    def _load_speaker_embedding(self) -> None:
        if np is None:
            return
        speakers = self.cfg.get("speakers")
        cands: List[Path] = []
        if isinstance(speakers, list):
            for sp in speakers:
                name = str(sp).strip()
                if not name:
                    continue
                cands.append(self.root / f"{name}.emb")
                cands.append(self.root / name)
                cands.append(self.base_dir / f"{name}.emb")
        cands.extend(sorted(self.root.glob("*.emb")))
        cands.extend(sorted(self.base_dir.rglob("*.emb")))
        for p in cands:
            if p.is_file():
                try:
                    raw = p.read_bytes()
                    if len(raw) >= 16 and len(raw) % 4 == 0:
                        self.spk_embed_vec = np.frombuffer(raw, dtype="<f4").copy()
                        return
                except Exception:
                    continue

    def _load_dictionaries(self) -> None:
        # 1. OpenUtau dsdict*.yaml entries (`entries: [{grapheme: ..., phonemes: [...]}]`)
        for p in sorted(self.base_dir.rglob("*.yaml")) + sorted(self.base_dir.rglob("*.yml")):
            if "dsdict" not in p.name.lower():
                continue
            try:
                data = load_yaml_safe(p)
                entries = data.get("entries")
                if isinstance(entries, list):
                    for ent in entries:
                        if not isinstance(ent, dict):
                            continue
                        w = str(ent.get("grapheme") or "").strip().lower()
                        phs = ent.get("phonemes")
                        if isinstance(phs, str):
                            phs = phs.split()
                        if w and isinstance(phs, list) and phs and w not in self.word_dict:
                            self.word_dict[w] = [str(x) for x in phs if str(x).strip()]
            except Exception:
                continue
        # 2. Classic tab/space dictionary .txt files
        for p in sorted(self.base_dir.rglob("*.txt")):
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

    def lookup_phoneme(self, ph: str, lang_hint: str = "mandarin") -> Tuple[int, int]:
        """Returns (phoneme_id, language_id)."""
        prefs = LANG_PREFIX_MAP.get(lang_hint.lower(), ("zh", "cmn", "mandarin"))

        def lang_id_for_token(tok: str) -> int:
            if "/" in tok:
                lp = tok.split("/", 1)[0].lower()
                if lp in self.lang_to_id:
                    return self.lang_to_id[lp]
            for pr in prefs:
                if pr in self.lang_to_id:
                    return self.lang_to_id[pr]
            return 0

        if ph in self.phoneme_to_id:
            return self.phoneme_to_id[ph], lang_id_for_token(ph)
        # Try requested language prefixes first, then general fallback prefixes
        all_prefs = list(prefs) + ["zh", "mandarin", "cmn", "yue", "ja", "en"]
        seen = set()
        for pr in all_prefs:
            if pr in seen:
                continue
            seen.add(pr)
            cand = f"{pr}/{ph}"
            if cand in self.phoneme_to_id:
                return self.phoneme_to_id[cand], lang_id_for_token(cand)
        if ph.lower() in self.phoneme_to_id:
            return self.phoneme_to_id[ph.lower()], lang_id_for_token(ph.lower())
        for fallback in ("a", f"{prefs[0]}/a", "zh/a", "AP", "SP"):
            if fallback in self.phoneme_to_id:
                return self.phoneme_to_id[fallback], lang_id_for_token(fallback)
        return 0, 0

    def note_to_phones(self, lyric: str, ruby: str, lang: str) -> Tuple[List[str], str]:
        rb = (ruby or "").strip()
        default_hanzi = "cantonese" if ("yue" in self.lang_to_id and "zh" not in self.lang_to_id and "cmn" not in self.lang_to_id) else "mandarin"
        eff_lang = _detect_lang(lyric, rb, lang, default_hanzi)
        if rb.startswith("p:"):
            toks = rb[2:].strip().split()
            if toks:
                return toks, eff_lang
        if rb:
            rb_body = rb.split(":", 1)[1] if ":" in rb else rb
            low_body = rb_body.strip().lower()
            if low_body in self.word_dict:
                return self.word_dict[low_body], eff_lang
            if eff_lang == "cantonese":
                no_tone = re.sub(r"[1-6]", "", low_body)
                if no_tone in self.word_dict:
                    return self.word_dict[no_tone], eff_lang
                return split_cantonese_phones(rb_body), eff_lang
            if eff_lang == "japanese":
                return japanese_to_phones(rb_body), eff_lang
            if eff_lang == "english":
                return english_to_phones(rb_body), eff_lang
            if eff_lang == "korean":
                return korean_to_phones(rb_body), eff_lang
            norm = normalize_pinyin_syllable(rb_body)
            if norm in self.word_dict:
                return self.word_dict[norm], eff_lang
            return split_pinyin_phones(rb_body), eff_lang

        clean = re.sub(r"[\s,.;:!?()\[\]{}'\"，。、？！：；（）【】「」『』《》…—～·]+", "", lyric or "")
        if not clean or clean == "-":
            return [], eff_lang
        low = clean.lower()
        if low in self.word_dict:
            return self.word_dict[low], eff_lang
        if eff_lang == "japanese":
            return japanese_to_phones(clean), eff_lang
        if eff_lang == "english":
            return english_to_phones(clean), eff_lang
        if eff_lang == "korean":
            return korean_to_phones(clean), eff_lang
        if eff_lang == "cantonese":
            for ch in clean:
                if "\u4e00" <= ch <= "\u9fff":
                    jp = lookup_cantonese_char(ch)
                    if jp:
                        nt = re.sub(r"[1-6]$", "", jp)
                        if jp in self.word_dict:
                            return self.word_dict[jp], eff_lang
                        if nt in self.word_dict:
                            return self.word_dict[nt], eff_lang
                        return split_cantonese_phones(jp), eff_lang
            return split_cantonese_phones(low), eff_lang
        if lazy_pinyin is not None and any("\u4e00" <= ch <= "\u9fff" for ch in clean):
            pinyins = lazy_pinyin(clean, style=Style.NORMAL, errors="ignore")
            if pinyins:
                py = normalize_pinyin_syllable(pinyins[0])
                if py in self.word_dict:
                    return self.word_dict[py], eff_lang
                return split_pinyin_phones(py), eff_lang
        return split_pinyin_phones(low), eff_lang

    def _allocate_phone_durations(self, phones: List[str], n_frames: int, frame_sec: float) -> List[int]:
        """Distributes n_frames across ALL phonemes (never dropping middle vowel in 3+ phoneme syllables)."""
        k = len(phones)
        if k <= 1:
            return [n_frames]
        if n_frames <= k:
            # 1 frame for as many leading phones as fit, preserving vowel nucleus
            return [1] * n_frames
        if k == 2:
            cons = max(1, min(int(round(0.085 / frame_sec)), n_frames // 3))
            return [cons, n_frames - cons]
        # 3+ phonemes (e.g. onset consonant(s) + sustained vowel nucleus + coda consonant)
        # Heuristic: locate first phoneme containing a vowel letter as nucleus; fallback index 1
        nuc_idx = 1
        for i, ph in enumerate(phones):
            core = ph.split("/", 1)[-1].lower()
            if any(v in core for v in ("a", "e", "i", "o", "u", "v")):
                nuc_idx = i
                break
        short_cap = max(1, min(int(round(0.065 / frame_sec)), max(1, n_frames // (k + 1))))
        durs = [short_cap] * k
        non_nuc = sum(durs) - durs[nuc_idx]
        if non_nuc >= n_frames:
            durs = [1] * k
            non_nuc = k - 1
        durs[nuc_idx] = n_frames - non_nuc
        return durs

    def render_phrase(self, notes: List[Dict[str, Any]], lang: str, out_wav: Path, expression: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        assert np is not None
        if not notes:
            raise ValueError("empty phrase notes")
        if len(notes) > MAX_PHRASE_NOTES:
            raise ValueError(f"too many notes ({len(notes)} > {MAX_PHRASE_NOTES})")

        expr = expression or {}
        breath_bias = max(-1.0, min(1.0, float(expr.get("breathiness", 0.0) or 0.0)))
        tension_bias = max(-1.0, min(1.0, float(expr.get("tension", 0.0) or 0.0)))
        gender_bias = max(-1.0, min(1.0, float(expr.get("gender", 0.0) or 0.0)))
        vel_scale = max(0.5, min(1.5, float(expr.get("velocity", 1.0) or 1.0)))
        vib_scale = max(0.0, min(2.0, float(expr.get("vibratoDepth", 1.0) if expr.get("vibratoDepth") is not None else 1.0)))
        auto_breath = expr.get("autoBreath") is not False

        clean_notes: List[Dict[str, Any]] = []
        for n in notes:
            midi = float(n.get("midi", 60))
            s_raw = float(n.get("startSec", 0.0))
            d_raw = float(n.get("durSec", 0.25))
            if not (math.isfinite(midi) and math.isfinite(s_raw) and math.isfinite(d_raw)):
                raise ValueError("non-finite note timing or pitch")
            if midi < 0.0 or midi > 127.0:
                raise ValueError(f"midi pitch out of range: {midi}")
            if s_raw < 0.0 or d_raw <= 0.0 or d_raw > MAX_NOTE_DUR_SEC:
                raise ValueError(f"note timing out of bounds: start={s_raw}, dur={d_raw}")
            clean_notes.append({
                "midi": midi,
                "startSec": s_raw,
                "durSec": d_raw,
                "lyric": str(n.get("lyric", "")),
                "ruby": str(n.get("ruby", "")),
                "velocity": float(n.get("velocity", 88) or 88),
                "isGliss": bool(n.get("isGliss", False)),
                "breathBefore": bool(n.get("breathBefore", False)),
            })

        frame_sec = self.hop_size / float(self.sample_rate)
        t0 = min(n["startSec"] for n in clean_notes)
        t_end = max(n["startSec"] + max(0.05, n["durSec"]) for n in clean_notes)
        if (t_end - t0) > MAX_PHRASE_SPAN_SEC:
            raise ValueError(f"phrase span too long ({t_end - t0:.2f}s > {MAX_PHRASE_SPAN_SEC}s)")

        pad_pre = 0.06
        pad_post = 0.14
        total_sec = max(0.25, (t_end - t0) + pad_pre + pad_post)
        total_frames = max(8, int(round(total_sec / frame_sec)))
        if total_frames > MAX_PHRASE_FRAMES:
            raise ValueError(f"phrase frame count exceeds safety cap ({total_frames} > {MAX_PHRASE_FRAMES})")

        tokens_list: List[int] = []
        langs_list: List[int] = []
        durs_list: List[int] = []
        f0 = np.zeros((total_frames,), dtype=np.float32)

        def midi_to_hz(m: float) -> float:
            return 440.0 * (2.0 ** ((m - 69.0) / 12.0))

        sp_id, sp_lang = self.lookup_phoneme("SP", lang)
        ap_id, ap_lang = self.lookup_phoneme("AP", lang)
        has_distinct_ap = auto_breath and ap_id != sp_id
        cursor_frame = 0
        last_vowel_id, last_vowel_lang = self.lookup_phoneme("a", lang)
        energy_curve = np.full((total_frames,), -12.0, dtype=np.float32)
        breath_curve = np.full((total_frames,), -30.0 + breath_bias * 14.0, dtype=np.float32)
        tension_curve = np.full((total_frames,), tension_bias * 0.45, dtype=np.float32)

        # Monophonic deduplication for simultaneous onsets (take highest pitch if chord occurs on vocal track)
        ordered = sorted(clean_notes, key=lambda x: (x["startSec"], -x["midi"]))
        for idx_n, n in enumerate(ordered):
            if cursor_frame >= total_frames:
                break
            s_sec = n["startSec"] - t0 + pad_pre
            d_sec = max(0.05, n["durSec"])
            raw_start = int(round(s_sec / frame_sec))
            if raw_start < cursor_frame and int(round((s_sec + d_sec) / frame_sec)) <= cursor_frame:
                continue  # completely overlapped simultaneous chord note
            f_start = max(cursor_frame, min(total_frames - 1, raw_start))
            f_end = max(f_start + 1, min(total_frames, int(round((s_sec + d_sec) / frame_sec))))
            if f_end <= f_start or f_start >= total_frames:
                continue
            if f_start > cursor_frame:
                gap_fr = f_start - cursor_frame
                want_ap = has_distinct_ap and gap_fr >= 2 and (n["breathBefore"] or gap_fr * frame_sec >= 0.35)
                ap_fr = min(gap_fr, min(int(round(0.16 / frame_sec)), max(1, int(gap_fr * 0.55)))) if want_ap else 0
                sp_fr = gap_fr - ap_fr
                if sp_fr > 0:
                    tokens_list.append(sp_id)
                    langs_list.append(sp_lang)
                    durs_list.append(sp_fr)
                if ap_fr > 0:
                    tokens_list.append(ap_id)
                    langs_list.append(ap_lang)
                    durs_list.append(ap_fr)

            hz = midi_to_hz(n["midi"])
            n_frames = f_end - f_start
            t_arr = np.arange(n_frames, dtype=np.float32) * frame_sec
            if d_sec >= 0.30 and n_frames > 1 and vib_scale > 0.0:
                env = np.clip((t_arr - 0.12) / 0.18, 0.0, 1.0)
                vib = 1.0 + 0.0085 * vib_scale * env * np.sin(2.0 * math.pi * 5.4 * t_arr)
                f0[f_start:f_end] = hz * vib
            else:
                f0[f_start:f_end] = hz
            if n["isGliss"] and idx_n + 1 < len(ordered) and n_frames > 3:
                nxt_hz = midi_to_hz(ordered[idx_n + 1]["midi"])
                g0 = int(n_frames * 0.45)
                u = np.linspace(0.0, 1.0, n_frames - g0, dtype=np.float32)
                sm = u * u * (3.0 - 2.0 * u)
                f0[f_start + g0 : f_end] = hz * np.power(nxt_hz / max(1.0, hz), sm)
            norm_vel = max(0.25, min(1.25, n["velocity"] / 96.0))
            energy_curve[f_start:f_end] = -12.0 + (norm_vel - 0.9) * 14.0
            breath_curve[f_start:f_end] = -30.0 + breath_bias * 14.0 + (1.0 - norm_vel) * 6.0
            tension_curve[f_start:f_end] = tension_bias * 0.45 + (norm_vel - 0.9) * 0.25

            phones, eff_lang = self.note_to_phones(n["lyric"], n["ruby"], lang)
            if not phones:
                tokens_list.append(last_vowel_id)
                langs_list.append(last_vowel_lang)
                durs_list.append(n_frames)
            else:
                ph_durs = self._allocate_phone_durations(phones, n_frames, frame_sec)
                use_phones = phones[:len(ph_durs)]
                for ph, p_fr in zip(use_phones, ph_durs):
                    pid, lid = self.lookup_phoneme(ph, eff_lang)
                    tokens_list.append(pid)
                    langs_list.append(lid)
                    durs_list.append(p_fr)
                    last_vowel_id, last_vowel_lang = pid, lid
            cursor_frame = f_end

        if cursor_frame < total_frames:
            tokens_list.append(sp_id)
            langs_list.append(sp_lang)
            durs_list.append(total_frames - cursor_frame)

        # Ensure exact frame-sum invariant
        diff = total_frames - sum(durs_list)
        if diff != 0 and durs_list:
            durs_list[-1] = max(1, durs_list[-1] + diff)

        voiced = np.where(f0 > 1.0)[0]
        if len(voiced) > 0:
            first_v = f0[voiced[0]]
            last_v = f0[voiced[-1]]
            f0 = np.interp(np.arange(total_frames), voiced, f0[voiced], left=first_v, right=last_v).astype(np.float32)
        else:
            f0[:] = 261.63

        tokens_arr = np.array([tokens_list], dtype=np.int64)
        langs_arr = np.array([langs_list], dtype=np.int64)
        durs_arr = np.array([durs_list], dtype=np.int64)
        f0_arr = f0[None, :].astype(np.float32)

        max_depth = float(self.meta.get("maxDepth") or 1.0)
        ac_inputs: Dict[str, Any] = {}
        for inp in self.acoustic.get_inputs():
            name = inp.name
            itype = str(getattr(inp, "type", "")).lower()
            if name == "tokens":
                ac_inputs[name] = tokens_arr
            elif name == "languages":
                ac_inputs[name] = langs_arr
            elif name == "durations":
                ac_inputs[name] = durs_arr
            elif name == "f0":
                ac_inputs[name] = f0_arr
            elif name == "speedup":
                ac_inputs[name] = _make_scalar_or_1d(inp, 10, default_int=True)
            elif name == "steps":
                ac_inputs[name] = _make_scalar_or_1d(inp, 10, default_int=True)
            elif name == "depth":
                if "int" in itype:
                    # Classic integer diffusion depth (divisible by speedup=10)
                    d_int = max(10, int(round(min(1.0, max_depth) * 1000)) // 10 * 10)
                    ac_inputs[name] = _make_scalar_or_1d(inp, d_int, default_int=True)
                else:
                    ac_inputs[name] = _make_scalar_or_1d(inp, min(1.0, max_depth), default_int=False)
            elif name == "velocity":
                ac_inputs[name] = np.full((1, total_frames), vel_scale, dtype=np.float32)
            elif name == "breathiness":
                ac_inputs[name] = breath_curve[None, :].astype(np.float32)
            elif name == "energy":
                ac_inputs[name] = energy_curve[None, :].astype(np.float32)
            elif name == "voicing":
                ac_inputs[name] = np.full((1, total_frames), -6.0, dtype=np.float32)
            elif name == "gender":
                ac_inputs[name] = np.full((1, total_frames), gender_bias * 0.35, dtype=np.float32)
            elif name == "tension":
                ac_inputs[name] = tension_curve[None, :].astype(np.float32)
            elif name == "mouth_opening":
                ac_inputs[name] = np.zeros((1, total_frames), dtype=np.float32)
            elif name == "spk_embed":
                dim = inp.shape[-1] if isinstance(inp.shape[-1], int) else 256
                if self.spk_embed_vec is not None and self.spk_embed_vec.size == dim:
                    ac_inputs[name] = np.broadcast_to(self.spk_embed_vec[None, None, :], (1, total_frames, dim)).copy()
                else:
                    ac_inputs[name] = np.zeros((1, total_frames, dim), dtype=np.float32)

        mel = self.acoustic.run(None, ac_inputs)[0]
        if mel.ndim == 2:
            mel = mel[None, :, :]
        # Convert mel_base between acoustic and vocoder if mismatched (e <-> 10)
        ac_base = self.meta.get("acousticMelBase", "e")
        voc_base = self.meta.get("vocoderMelBase", ac_base)
        if ac_base == "e" and voc_base == "10":
            mel = mel * np.float32(0.4342944819)  # ln -> log10
        elif ac_base == "10" and voc_base == "e":
            mel = mel * np.float32(2.3025850930)  # log10 -> ln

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
        pcm_f = np.nan_to_num(pcm_f, nan=0.0, posinf=0.0, neginf=0.0)
        peak = float(np.max(np.abs(pcm_f))) if pcm_f.size > 0 else 0.0
        if peak > 0.98 and math.isfinite(peak):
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
                req_notes = list(req.get("notes") or [])
                if not req_notes:
                    raise ValueError("empty phrase notes")
                if len(req_notes) > MAX_PHRASE_NOTES:
                    raise ValueError(f"too many notes ({len(req_notes)} > {MAX_PHRASE_NOTES})")
                min_s = float("inf")
                max_e = float("-inf")
                for n in req_notes:
                    m_v = float(n.get("midi", 60))
                    s_v = float(n.get("startSec", 0.0))
                    d_v = float(n.get("durSec", 0.25))
                    if not (math.isfinite(m_v) and math.isfinite(s_v) and math.isfinite(d_v)):
                        raise ValueError("non-finite note timing or pitch")
                    if m_v < 0.0 or m_v > 127.0:
                        raise ValueError(f"midi pitch out of range: {m_v}")
                    if s_v < 0.0 or d_v <= 0.0 or d_v > MAX_NOTE_DUR_SEC:
                        raise ValueError(f"note timing out of bounds: start={s_v}, dur={d_v}")
                    if s_v < min_s:
                        min_s = s_v
                    if s_v + max(0.05, d_v) > max_e:
                        max_e = s_v + max(0.05, d_v)
                if (max_e - min_s) > MAX_PHRASE_SPAN_SEC:
                    raise ValueError(f"phrase span too long ({max_e - min_s:.2f}s > {MAX_PHRASE_SPAN_SEC}s)")
                vb_key = str(Path(str(req.get("voicebankDir", ""))).resolve())
                rt = cache.get(vb_key)
                if rt is None:
                    # Keep max 1 voicebank loaded in RAM at once (safe on 3.6 GiB VPS!)
                    cache.clear()
                    rt = VoicebankRuntime(Path(vb_key))
                    cache[vb_key] = rt
                info = rt.render_phrase(
                    notes=req_notes,
                    lang=str(req.get("lang") or "auto"),
                    out_wav=Path(str(req.get("outWav", ""))),
                    expression=req.get("expression") if isinstance(req.get("expression"), dict) else None,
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
        _PROTO_OUT.write(json.dumps(resp, ensure_ascii=False) + "\n")
        _PROTO_OUT.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

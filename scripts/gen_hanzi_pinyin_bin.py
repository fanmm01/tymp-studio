#!/usr/bin/env python3
"""
Generates the compact cross-platform Hanzi -> Mandarin Pinyin binary table
(frontend/public/svs/hanzi_pinyin.bin) shared by Android Java (SvsPhonemizer)
and Web/PWA TypeScript (hanziPinyin.ts).

Binary format (little-endian):
  [0..3]    ASCII magic "TYPY"
  [4..5]    uint16 syllable_count (N)
  [6..9]    uint32 pool_byte_len (P)
  [10..10+P-1]  UTF-8 NUL-separated syllable strings (N entries, ü normalized to v)
  [10+P..]  20,992 x uint16 indices for Unicode U+4E00..U+9FFF (0xFFFF = unmapped)

Source data: pypinyin (MIT License) / Unicode Unihan kMandarin.
"""
from __future__ import annotations

import re
import struct
from pathlib import Path

from pypinyin import Style, lazy_pinyin  # type: ignore

CJK_START = 0x4E00
CJK_END = 0xA000
CJK_COUNT = CJK_END - CJK_START  # 20,992

TONE_STRIP = str.maketrans({
    "ā": "a", "á": "a", "ǎ": "a", "à": "a",
    "ē": "e", "é": "e", "ě": "e", "è": "e",
    "ī": "i", "í": "i", "ǐ": "i", "ì": "i",
    "ō": "o", "ó": "o", "ǒ": "o", "ò": "o",
    "ū": "u", "ú": "u", "ǔ": "u", "ù": "u",
    "ǖ": "v", "ǘ": "v", "ǚ": "v", "ǜ": "v", "ü": "v",
})


def norm_syllable(raw: str) -> str:
    s = raw.strip().lower().translate(TONE_STRIP)
    s = re.sub(r"[1-5]", "", s)
    s = re.sub(r"[^a-zv]", "", s)
    return s


def main() -> int:
    root = Path(__file__).resolve().parent.parent
    out_path = root / "frontend" / "public" / "svs" / "hanzi_pinyin.bin"
    out_path.parent.mkdir(parents=True, exist_ok=True)

    syllables: list[str] = []
    syl_to_idx: dict[str, int] = {}
    indices: list[int] = [0xFFFF] * CJK_COUNT
    mapped = 0

    for offset in range(CJK_COUNT):
        ch = chr(CJK_START + offset)
        res = lazy_pinyin(ch, style=Style.NORMAL, errors="ignore")
        if not res:
            continue
        syl = norm_syllable(res[0])
        if not syl:
            continue
        idx = syl_to_idx.get(syl)
        if idx is None:
            idx = len(syllables)
            syllables.append(syl)
            syl_to_idx[syl] = idx
        indices[offset] = idx
        mapped += 1

    assert len(syllables) < 0xFFFE, f"too many syllables: {len(syllables)}"
    pool = ("\0".join(syllables) + "\0").encode("utf-8")

    with out_path.open("wb") as f:
        f.write(b"TYPY")
        f.write(struct.pack("<HI", len(syllables), len(pool)))
        f.write(pool)
        f.write(struct.pack(f"<{CJK_COUNT}H", *indices))

    # Self-verify round-trip on representative Hanzi
    raw = out_path.read_bytes()
    assert raw[:4] == b"TYPY"
    n_syl, pool_len = struct.unpack_from("<HI", raw, 4)
    dec_pool = raw[10 : 10 + pool_len].decode("utf-8").split("\0")[:n_syl]
    idx_base = 10 + pool_len
    assert len(raw) == idx_base + CJK_COUNT * 2

    def lookup(c: str) -> str:
        cp = ord(c)
        if cp < CJK_START or cp >= CJK_END:
            return ""
        i = struct.unpack_from("<H", raw, idx_base + (cp - CJK_START) * 2)[0]
        return dec_pool[i] if i < len(dec_pool) else ""

    checks = {"一": "yi", "中": "zhong", "啊": "a", "绿": "lv", "女": "nv", "梦": "meng", "春": "chun", "风": "feng"}
    for k, want in checks.items():
        got = lookup(k)
        assert got == want, f"mismatch for {k}: got {got!r}, want {want!r}"

    print(f"[OK] {out_path} ({len(raw):,} bytes, {n_syl} syllables, {mapped}/{CJK_COUNT} CJK mapped)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

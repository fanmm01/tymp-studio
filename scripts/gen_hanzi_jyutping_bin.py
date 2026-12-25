#!/usr/bin/env python3
"""
Generates the compact cross-platform Hanzi -> Cantonese Jyutping binary table
(frontend/public/svs/hanzi_jyutping.bin) shared by Android Java (SvsPhonemizer),
Web/PWA TypeScript (hanziPinyin.ts + cantoneseToneLint.ts), and Desktop Python.

Binary format (little-endian):
  [0..3]         ASCII magic "TYJP"
  [4..5]         uint16 syllable_count (N)
  [6..9]         uint32 pool_byte_len (P)
  [10..10+P-1]   UTF-8 NUL-separated lowercase tone-bearing Jyutping strings (e.g. "hoi2", "jat6")
  [10+P..]       20,992 x uint16 indices for Unicode U+4E00..U+9FFF (0xFFFF = unmapped)

Source data: ToJyutping / rime-cantonese (CC-BY-4.0 / MIT).
"""
from __future__ import annotations

import re
import struct
from pathlib import Path

import ToJyutping  # type: ignore

CJK_START = 0x4E00
CJK_END = 0xA000
CJK_COUNT = CJK_END - CJK_START  # 20,992

JP_RE = re.compile(r"^[a-z]+[1-6]$")


def norm_jyutping(raw: str | None) -> str:
    if not raw:
        return ""
    s = raw.strip().lower().split()[0]
    return s if JP_RE.match(s) else ""


def main() -> int:
    root = Path(__file__).resolve().parent.parent
    out_path = root / "frontend" / "public" / "svs" / "hanzi_jyutping.bin"
    out_path.parent.mkdir(parents=True, exist_ok=True)

    syllables: list[str] = []
    syl_to_idx: dict[str, int] = {}
    indices: list[int] = [0xFFFF] * CJK_COUNT
    mapped = 0

    for offset in range(CJK_COUNT):
        ch = chr(CJK_START + offset)
        pairs = ToJyutping.get_jyutping_list(ch)
        if not pairs or not pairs[0][1]:
            continue
        syl = norm_jyutping(pairs[0][1])
        if not syl:
            continue
        idx = syl_to_idx.get(syl)
        if idx is None:
            idx = len(syllables)
            syllables.append(syl)
            syl_to_idx[syl] = idx
        indices[offset] = idx
        mapped += 1

    assert len(syllables) < 0xFFFE, f"too many jyutping syllables: {len(syllables)}"
    pool = ("\0".join(syllables) + "\0").encode("utf-8")

    with out_path.open("wb") as f:
        f.write(b"TYJP")
        f.write(struct.pack("<HI", len(syllables), len(pool)))
        f.write(pool)
        f.write(struct.pack(f"<{CJK_COUNT}H", *indices))

    # Self-verify round-trip on representative Cantonese characters
    raw = out_path.read_bytes()
    assert raw[:4] == b"TYJP"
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

    checks = {"海": "hoi2", "阔": "fut3", "天": "tin1", "空": "hung1", "爱": "oi3", "梦": "mung6", "风": "fung1", "一": "jat1"}
    for k, want in checks.items():
        got = lookup(k)
        assert got == want, f"mismatch for {k}: got {got!r}, want {want!r}"

    print(f"[OK] {out_path} ({len(raw):,} bytes, {n_syl} jyutping syllables, {mapped}/{CJK_COUNT} CJK mapped)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

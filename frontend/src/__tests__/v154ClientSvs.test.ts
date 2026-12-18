import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { engineController, svsApi } from '../api/client';
import {
  allocatePhoneDurations,
  buildPcm16MonoWav,
  ClientPhonemizer,
  parseDsDictYaml,
  parseHanziPinyinBin,
  parseOnnxInputSpecs,
  parseTxtDict,
  validateSvsNotes,
} from '../svs/hanziPinyin';

describe('v1.5.4 Client-Side DiffSinger SVS Architecture', () => {
  it('parses the 44 KB hanzi_pinyin.bin table accurately and resolves dsdict + ruby overrides', () => {
    const binPath = path.resolve(process.cwd(), 'public', 'svs', 'hanzi_pinyin.bin');
    const raw = fs.readFileSync(binPath);
    expect(raw.byteLength).toBeGreaterThan(40000);
    expect(raw.byteLength).toBeLessThan(65536);

    const table = parseHanziPinyinBin(raw);
    expect(table.lookupChar('一')).toBe('yi');
    expect(table.lookupChar('中')).toBe('zhong');
    expect(table.lookupChar('绿')).toBe('lv');
    expect(table.lookupChar('梦')).toBe('meng');
    expect(table.lookupChar('春')).toBe('chun');
    expect(table.lookupChar('风')).toBe('feng');

    const ph = new ClientPhonemizer(table);
    ph.loadPhonemes(
      JSON.stringify({ SP: 0, AP: 1, 'zh/ch': 2, 'zh/un': 3, 'yue/h': 4, 'yue/oi': 5, 'zh/a': 6 }),
      true
    );
    ph.loadLanguages(JSON.stringify({ zh: 0, yue: 1 }));
    parseDsDictYaml(
      'entries:\n  - grapheme: chun\n    phonemes: [ch, un]\n  - grapheme: hoi\n    phonemes:\n      - yue/h\n      - yue/oi\n',
      ph.wordDict
    );
    parseTxtDict('feng\tf eng\n', ph.wordDict);

    const r1 = ph.noteToPhones('春', '', 'mandarin');
    expect(r1.phones).toEqual(['ch', 'un']);
    expect(ph.lookupPhoneme('ch', r1.effLang)).toEqual([2, 0]);

    const r2 = ph.noteToPhones('海', 'yue:hoi2', 'mandarin');
    expect(r2.effLang).toBe('yue');
    expect(r2.phones).toEqual(['yue/h', 'yue/oi']);
    expect(ph.lookupPhoneme('yue/oi', r2.effLang)).toEqual([5, 1]);

    const r3 = ph.noteToPhones('风', '', 'mandarin');
    expect(r3.phones).toEqual(['f', 'eng']);

    const durs = allocatePhoneDurations(['k', 'aa', 't'], 40, 512 / 44100);
    expect(durs.reduce((a, b) => a + b, 0)).toBe(40);
    expect(durs[1]).toBeGreaterThan(durs[0]);
    expect(durs[1]).toBeGreaterThan(durs[2]);
  });

  it('enforces P0-2 safety guards and encodes valid PCM16 mono WAV', () => {
    expect(() => validateSvsNotes([])).toThrow();
    expect(() => validateSvsNotes([{ midi: 130, startSec: 0, durSec: 0.5, lyric: 'a' }])).toThrow();
    expect(() => validateSvsNotes([{ midi: 60, startSec: 0, durSec: 25, lyric: 'a' }])).toThrow();
    expect(() =>
      validateSvsNotes([
        { midi: 60, startSec: 0, durSec: 0.5, lyric: 'a' },
        { midi: 62, startSec: 35, durSec: 0.5, lyric: 'b' },
      ])
    ).toThrow();

    const pcm = new Float32Array([0, Number.NaN, Infinity, 2.0, -2.0]);
    const wav = buildPcm16MonoWav(pcm, 48000);
    expect(wav.byteLength).toBe(44 + pcm.length * 2);
    const dv = new DataView(wav);
    expect(String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3))).toBe('RIFF');
    expect(dv.getUint32(24, true)).toBe(48000);
  });

  it('routes all svsApi calls strictly to Android native TympSvs plugin across offline, hybrid, and remote modes (0 remote server calls)', async () => {
    const prevMode = engineController.getMode();
    const origWindow = (globalThis as Record<string, unknown>).window;
    const origFetch = globalThis.fetch;

    const fakeWav = buildPcm16MonoWav(new Float32Array(128), 44100);
    const mockPlugin = {
      getStatus: vi.fn(async () => ({
        available: true,
        deploymentScope: 'android-native' as const,
        hasOnnxRuntime: true,
        hasPyPinyin: true,
        workerLoaded: false,
        voicebanks: [],
        cacheCount: 0,
        cacheBytes: 0,
        maxCacheBytes: 256 * 1024 * 1024,
        freeStorageBytes: 4 * 1024 * 1024 * 1024,
      })),
      installPreset: vi.fn(async () => ({ ok: true, started: true, presetId: 'chiaki-diffsinger' })),
      installFromUrl: vi.fn(async () => ({ ok: true, started: true, voicebankId: 'custom-vb' })),
      cancelInstall: vi.fn(async () => ({ cancelled: true })),
      pickAndImportZip: vi.fn(async () => ({ ok: true, cancelled: false, voicebank: { id: 'local', name: 'Local', languages: ['mandarin'], preset: false, installed: true, ready: true } })),
      deleteVoicebank: vi.fn(async () => ({ ok: true })),
      clearCache: vi.fn(async () => ({ ok: true })),
      unloadEngine: vi.fn(async () => ({ ok: true })),
      renderPhrase: vi.fn(async () => ({
        filePath: '/data/user/0/studio.tymp.mobile/files/svs/cache/abc.wav',
        cacheHit: false,
        singer: 'CHiAKi 千亞紀',
        sampleRate: 44100,
        frames: 128,
        durationSec: 0.003,
        padPreSec: 0.06,
      })),
    };

    const fetchedUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      fetchedUrls.push(u);
      if (u.startsWith('https://localhost/_capacitor_file_')) {
        return new Response(fakeWav, { status: 200 });
      }
      throw new Error(`SVS must never call remote server URL: ${u}`);
    }) as typeof fetch;

    (globalThis as Record<string, unknown>).window = {
      Capacitor: {
        isNativePlatform: () => true,
        getPlatform: () => 'android',
        convertFileSrc: (p: string) => `https://localhost/_capacitor_file_${p}`,
        Plugins: { TympSvs: mockPlugin },
      },
    };

    try {
      for (const mode of ['offline', 'hybrid', 'remote'] as const) {
        engineController.setMode(mode);
        expect(svsApi.deploymentScope()).toBe('android-native');
        expect(svsApi.canPickNativeZip()).toBe(true);

        const st = await svsApi.status(true);
        expect(st.deploymentScope).toBe('android-native');
        expect(st.available).toBe(true);

        await svsApi.installPreset('chiaki-diffsinger');
        await svsApi.installFromUrl('https://example.com/singer.zip', 'Test');
        await svsApi.cancelInstall();
        const imp = await svsApi.pickAndImportNativeZip();
        expect(imp.ok).toBe(true);
        await svsApi.deleteVoicebank('local');
        await svsApi.clearCache();
        await svsApi.unloadEngine();

        const rendered = await svsApi.renderPhrase({
          voicebankId: 'chiaki-diffsinger',
          lang: 'mandarin',
          notes: [{ midi: 60, startSec: 0, durSec: 0.5, lyric: '梦' }],
        });
        expect(rendered.wav.byteLength).toBe(fakeWav.byteLength);
        expect(rendered.singer).toBe('CHiAKi 千亞紀');
      }
      expect(mockPlugin.getStatus).toHaveBeenCalledTimes(3);
      expect(mockPlugin.installPreset).toHaveBeenCalledTimes(3);
      expect(fetchedUrls.some((u) => u.includes('/api/v1/svs'))).toBe(false);
    } finally {
      (globalThis as Record<string, unknown>).window = origWindow;
      globalThis.fetch = origFetch;
      engineController.setMode(prevMode);
    }
  });

  it('never calls remote server /api/v1/svs/* in Web/PWA remote mode either (strictly client-side OPFS)', async () => {
    const prevMode = engineController.getMode();
    const origFetch = globalThis.fetch;
    const remoteCalls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      remoteCalls.push(u);
      throw new Error(`unexpected fetch: ${u}`);
    }) as typeof fetch;

    engineController.setMode('remote');
    try {
      expect(svsApi.deploymentScope()).toBe('web-opfs');
      const st = await svsApi.status();
      expect(st.deploymentScope).toBe('web-opfs');
      expect(st.voicebanks.map((v) => v.id)).toContain('chiaki-diffsinger');
      expect(st.voicebanks.map((v) => v.id)).toContain('qixuan-diffsinger');
      expect(remoteCalls.filter((u) => u.includes('/api/v1/svs'))).toEqual([]);
    } finally {
      globalThis.fetch = origFetch;
      engineController.setMode(prevMode);
    }
  });

  it('parseOnnxInputSpecs extracts exact elemType and rank/dims from ONNX protobuf headers', () => {
    const varint = (n: number): number[] => {
      const out: number[] = [];
      let v = n >>> 0;
      while (true) {
        const b = v & 0x7f;
        v >>>= 7;
        if (v) out.push(b | 0x80);
        else { out.push(b); break; }
      }
      return out;
    };
    const fVar = (fn: number, val: number) => [...varint((fn << 3) | 0), ...varint(val)];
    const fBytes = (fn: number, b: number[]) => [...varint((fn << 3) | 2), ...varint(b.length), ...b];
    const fStr = (fn: number, s: string) => fBytes(fn, Array.from(new TextEncoder().encode(s)));
    const vi = (name: string, et: number, dims: Array<number | string>) => {
      const shp: number[] = [];
      for (const d of dims) shp.push(...fBytes(1, typeof d === 'number' ? fVar(1, d) : fStr(2, d)));
      const tt = [...fVar(1, et), ...fBytes(2, shp)];
      return [...fStr(1, name), ...fBytes(2, fBytes(1, tt))];
    };
    const graph = [
      ...fBytes(11, vi('speedup', 7, [1])),
      ...fBytes(11, vi('depth', 1, [])),
      ...fBytes(11, vi('spk_embed', 1, [1, 'T', 128])),
    ];
    const model = new Uint8Array([...fVar(1, 7), ...fBytes(7, graph)]);
    const specs = parseOnnxInputSpecs(model);
    expect(specs.get('speedup')).toEqual({ name: 'speedup', elemType: 7, dims: [1] });
    expect(specs.get('depth')).toEqual({ name: 'depth', elemType: 1, dims: [] });
    expect(specs.get('spk_embed')).toEqual({ name: 'spk_embed', elemType: 1, dims: [1, 'T', 128] });
  });
});

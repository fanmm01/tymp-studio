# Third-Party Software & Voicebank Notices

Tymp Studio itself is licensed under the **Apache License 2.0** (see `LICENSE`).
The project integrates or optionally interoperates with the following open-source libraries and on-demand singing voicebanks:

## 1. Open-Source Libraries & Runtimes

| Component | License | Purpose |
|---|---|---|
| OpenVPI DiffSinger / NSF-HiFiGAN ONNX spec | Apache-2.0 / MIT | Neural singing voice synthesis inference specification (`svs_worker/tymp_svs_worker.py`) |
| ONNX Runtime (`onnxruntime`) | MIT | CPU / DirectML neural inference engine (optional local/server Python runtime) |
| `pypinyin` | MIT | Mandarin Hanzi-to-Pinyin grapheme-to-phoneme conversion |
| `NumPy` / `SciPy` / `SoundFile` | BSD-3-Clause | Audio waveform, DSP & tensor math in SVS & AudioTools workers |
| `PyYAML` | MIT | OpenUtau / OpenVPI `dsconfig.yaml` voicebank metadata parsing |
| `Wails v2` | MIT | Desktop WebView2 application shell |
| `Capacitor 7` | MIT | Android / iOS native mobile bridge |
| `spessasynth_lib` / `spessasynth_core` | Apache-2.0 | WebAudio AudioWorklet & offline pure-client SoundFont (.sf2/.sf3) synthesis |
| `opensheetmusicdisplay` (`3.0.0`) | BSD-3-Clause | Zero-dependency in-app live 5-line Staff Notation (MusicXML 4.0) engraving |
| `ToJyutping` / `rime-cantonese` | MIT / CC-BY-4.0 | Offline Cantonese Jyutping dictionary (`hanzi_jyutping.bin`) for SVS & 0243 tone-melody lint |
| `fflate` | MIT | Client-side `.mxl` / ZIP / Stem archive compression & extraction |
| `Zustand` | MIT | Frontend state store |
| `Lucide React` | ISC | UI icons |
| `gorilla/websocket` | BSD-2-Clause | Real-time WebSocket event streaming |
| `golang.org/x/crypto` | BSD-3-Clause | Argon2id password hashing |

## 2. Optional On-Demand Singing Voicebanks (NOT Bundled in Git or APK)

Tymp Studio does **not** bundle any neural voicebank weights in source control, desktop installers, or Android APKs. Users download voicebanks on demand from their upstream maintainers and agree to each voicebank's terms of use:

1. **CHiAKi 千亞紀 (OpenVPI DiffSinger)**
   - Upstream: https://huggingface.co/chiakic/chiaki-diffsinger (Homepage: https://chiaki.ch/en/character/chiaki)
   - Vocoder (`chiaki_vocoder`): Apache-2.0
   - Usage terms: Free for personal / non-commercial and derivative creative use with explicit attribution (`Vocals: CHiAKi (DiffSinger)`). Please consult the upstream repository `README` / `character.txt` for full character & commercial terms.

2. **绮萱 Qixuan (OpenVPI DiffSinger)**
   - Upstream: https://github.com/yqzhishen/qixuan-diffsinger
   - Usage terms: Free Mandarin DiffSinger voicebank; requires explicit singer attribution (`Vocals: 绮萱 Qixuan (DiffSinger)`). Please consult the upstream repository `README` / `character.txt` for full voicebank terms.

3. **User-Imported OpenUtau DiffSinger Voicebanks**
   - Users may import any local OpenUtau-compatible DiffSinger voicebank (`.zip` or directory) at their own discretion and remain responsible for honoring the respective voicebank's license and attribution notices.

## 3. Optional On-Demand Audio Separation & Transcription ONNX Models (NOT Bundled in Git or APK)

Tymp Studio does **not** bundle any neural audio separation or transcription model weights in source control, desktop installers, or Android APKs. Desktop and self-hosted server users may optionally download or import open-source ONNX models on demand:

1. **UVR MDX-Net Models (`Kim_Vocal_2`, `UVR_MDXNET_KARA_2`, `UVR-MDX-NET-Inst_HQ_3`)**
   - Upstream: https://github.com/TRvlvr/model_repo (Ultimate Vocal Remover / audio-separator)
   - License: MIT
2. **Spotify Basic Pitch (`basic-pitch` ONNX)**
   - Upstream: https://github.com/spotify/basic-pitch
   - License: Apache-2.0

# Tymp Studio Mobile (Capacitor 7 — Android & iOS)

Shared React 18 / TS / Canvas 2D frontend (`../frontend/dist`) + pure ISO C99 WebAssembly engine (`../frontend/public/wasm/tymp-core.wasm`, ~262 KB) wrapped in Capacitor 7.

## Three Runtime Modes
- **🟢 Hybrid (在线同步)**: Local 0ms WASM AST parsing & offline editing (`Documents/TympStudio` + IndexedDB mirror) + SHA-256 bidirectional sync (`/api/v1/sync/manifest`) + `syncOutbox` automatic replay on reconnect + `If-Match` `409 Conflict` 3-way resolver + remote AI (`agy`) / MuseScore 4 / SV2 Bridge.
- **🌐 Remote Direct (远端直连)**: Directly browse and edit large remote server workspaces over HTTPS + Bearer token (with optional local WASM AST acceleration).
- **✈️ Offline Local (离线单机)**: Zero-network standalone scoring, `tympTools`, MusicXML 4.0, pure C99 SV2 `v196` `.svp` export (Decision D5), SMF Type 1 `.mid`, and A4 vector Jianpu `.svg`/HTML export.

## LAN & HTTPS Pairing
Start your self-hosted server allowing Capacitor's secure WebView origins:
```powershell
.\dist\tymp-studio-server.exe --serve 0.0.0.0:8765 --password-hash "<argon2id>" --allowed-origins "capacitor://localhost,https://localhost"
```
- **Public Internet**: Always place behind HTTPS/WSS (`Caddyfile.example`). WebSockets exchange your Bearer token for a **30-second one-time ticket** (`POST /api/v1/auth/ws-ticket`); permanent secrets are never sent in WS query strings.
- **Private LAN debugging**: `android/app/src/main/res/xml/network_security_config.xml` blocks cleartext traffic to the public Internet by default (`base-config cleartextTrafficPermitted="false"`), allowing only `localhost`, `127.0.0.1`, and Android emulator host `10.0.2.2`. To test unencrypted home LAN IPs (e.g. `192.168.1.20` or Tailscale `100.x.y.z`), add that specific host IP inside `<domain-config cleartextTrafficPermitted="true">` (never enable global cleartext in release builds). Note: under plain HTTP, `AudioWorklet` may be restricted and automatically falls back to the built-in WebAudio synth.

## Building Android APK / AAB
```powershell
.\scripts\build_android.ps1              # outputs dist\tymp-studio-android.apk
.\scripts\build_android.ps1 -Deploy      # builds + delta-installs via android CLI & launches
.\scripts\build_android.ps1 -Release -KeystorePath my.jks -KeystorePassword ... -KeyAlias ... -KeyPassword ...
.\scripts\build_android.ps1 -Bundle -KeystorePath ...  # Google Play .aab
```

## Building iOS / iPadOS (macOS CI / remote Mac)
```bash
./scripts/build_ios_ci.sh Release path/to/ExportOptions.plist
```
Also copy `templates/Info.plist.tymp.snippet` entries (`UIFileSharingEnabled`, `LSSupportsOpeningDocumentsInPlace`, `UTExportedTypeDeclarations` for `.tymp`) into `ios/App/App/Info.plist` after `npx cap add ios`.

param(
    [switch]$Release,
    [switch]$Bundle,
    [switch]$SkipWasm,
    [switch]$SkipFrontend,
    [switch]$Deploy,
    [string]$Device = "",
    [string]$KeystorePath = "",
    [string]$KeystorePassword = "",
    [string]$KeyAlias = "",
    [string]$KeyPassword = ""
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$frontendDir = Join-Path $root "frontend"
$mobileDir = Join-Path $root "mobile"
$androidDir = Join-Path $mobileDir "android"
$distDir = Join-Path $root "dist"
New-Item -ItemType Directory -Force -Path $distDir | Out-Null

# 1. Auto-detect Microsoft JDK 21 (or existing JAVA_HOME >= 21)
$jdkCandidates = @(
    $env:JAVA_HOME,
    "D:\Program Files\Microsoft\jdk-21.0.9.10-hotspot",
    "C:\Program Files\Microsoft\jdk-21.0.9.10-hotspot"
)
$jdkCandidates += (Get-ChildItem "D:\Program Files\Microsoft","C:\Program Files\Microsoft","C:\Program Files\Java" -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -match 'jdk-21' } | Select-Object -ExpandProperty FullName)
$foundJdk = $jdkCandidates | Where-Object { $_ -and (Test-Path (Join-Path $_ "bin\java.exe")) } | Select-Object -First 1
if (-not $foundJdk) {
    throw "JDK 21 not found. Please install JDK 21 or set JAVA_HOME."
}
$env:JAVA_HOME = $foundJdk
$env:PATH = (Join-Path $foundJdk "bin") + ";" + $env:PATH
Write-Host "[ENV] JAVA_HOME = $env:JAVA_HOME"

# 2. Auto-detect Android SDK
$sdkCandidates = @(
    $env:ANDROID_HOME,
    $env:ANDROID_SDK_ROOT,
    (Join-Path $env:LOCALAPPDATA "Android\Sdk")
)
$foundSdk = $sdkCandidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
if (-not $foundSdk) {
    throw "Android SDK not found. Set ANDROID_HOME or install under %LOCALAPPDATA%\Android\Sdk."
}
$env:ANDROID_HOME = $foundSdk
$env:ANDROID_SDK_ROOT = $foundSdk
$env:PATH = (Join-Path $foundSdk "platform-tools") + ";" + $env:PATH
Write-Host "[ENV] ANDROID_HOME = $env:ANDROID_HOME"

# 3. Optional WASM build
if (-not $SkipWasm) {
    $wasmFile = Join-Path $frontendDir "public\wasm\tymp-core.wasm"
    if (-not (Test-Path $wasmFile)) {
        Write-Host "=== Building pure C99 WASM core ==="
        & (Join-Path $PSScriptRoot "build_wasm.ps1")
        if ($LASTEXITCODE -ne 0) { throw "WASM build failed" }
    } else {
        Write-Host "[OK] Using existing $wasmFile ($([math]::Round((Get-Item $wasmFile).Length/1KB,1)) KB)"
    }
}

# 4. Build Vite frontend
if (-not $SkipFrontend) {
    Write-Host "=== Building Vite frontend ==="
    Push-Location $frontendDir
    try {
        & npm run build
        if ($LASTEXITCODE -ne 0) { throw "Frontend build failed" }
    } finally {
        Pop-Location
    }
}

# 5. Ensure mobile npm packages & sync Capacitor Android
Write-Host "=== Syncing Capacitor 7 Android project ==="
Push-Location $mobileDir
try {
    if (-not (Test-Path (Join-Path $mobileDir "node_modules"))) {
        & npm install
        if ($LASTEXITCODE -ne 0) { throw "mobile npm install failed" }
    }
    if (-not (Test-Path $androidDir)) {
        & npx cap add android
        if ($LASTEXITCODE -ne 0) { throw "npx cap add android failed" }
    }
    & npx cap sync android
    if ($LASTEXITCODE -ne 0) { throw "npx cap sync android failed" }
    # Strip Web-only onnxruntime-web WASM assets because Android uses native onnxruntime-android
    $apkOrtDir = Join-Path $androidDir "app\src\main\assets\public\ort-wasm"
    if (Test-Path $apkOrtDir) {
        Remove-Item -Recurse -Force $apkOrtDir
        Write-Host "[OK] Stripped web-only ort-wasm from Android APK assets"
    }
} finally {
    Pop-Location
}

# Ensure local.properties points to SDK (escaped backslashes)
$escapedSdk = $foundSdk -replace '\\', '\\'
"sdk.dir=$escapedSdk" | Set-Content -Path (Join-Path $androidDir "local.properties") -Encoding ASCII

# 6. Run Gradle build
Push-Location $androidDir
try {
    $gradleTask = if ($Bundle) {
        "bundleRelease"
    } elseif ($Release) {
        "assembleRelease"
    } else {
        "assembleDebug"
    }
    $gradleArgs = @($gradleTask, "--no-daemon")
    if (($Release -or $Bundle) -and $KeystorePath) {
        $gradleArgs += "-Pandroid.injected.signing.store.file=$KeystorePath"
        $gradleArgs += "-Pandroid.injected.signing.store.password=$KeystorePassword"
        $gradleArgs += "-Pandroid.injected.signing.key.alias=$KeyAlias"
        $gradleArgs += "-Pandroid.injected.signing.key.password=$KeyPassword"
    }
    Write-Host "=== Running gradlew $gradleTask ==="
    & .\gradlew.bat @gradleArgs
    if ($LASTEXITCODE -ne 0) { throw "Gradle $gradleTask failed (exit $LASTEXITCODE)" }
} finally {
    Pop-Location
}

# 7. Copy output into dist/
if ($Bundle) {
    $src = Join-Path $androidDir "app\build\outputs\bundle\release\app-release.aab"
    $dst = Join-Path $distDir "tymp-studio-android.aab"
} elseif ($Release) {
    $signed = Join-Path $androidDir "app\build\outputs\apk\release\app-release.apk"
    $unsigned = Join-Path $androidDir "app\build\outputs\apk\release\app-release-unsigned.apk"
    $src = if (Test-Path $signed) { $signed } else { $unsigned }
    $dst = Join-Path $distDir "tymp-studio-android-release.apk"
} else {
    $src = Join-Path $androidDir "app\build\outputs\apk\debug\app-debug.apk"
    $dst = Join-Path $distDir "tymp-studio-android.apk"
}

if (-not (Test-Path $src)) {
    throw "Expected Android artifact missing: $src"
}
Copy-Item -Force $src $dst
$fi = Get-Item $dst
$sha = (Get-FileHash -Path $dst -Algorithm SHA256).Hash.ToLowerInvariant()
Set-Content -Path ($dst + ".sha256") -Value ("{0}  {1}" -f $sha, $fi.Name) -Encoding Ascii
Write-Host ("=== [OK] Output: {0} ({1:N2} MB / {2:N0} bytes) ===" -f $fi.FullName, ($fi.Length / 1MB), $fi.Length)
Write-Host ("=== [OK] SHA-256: {0} ({1}.sha256) ===" -f $sha, $fi.Name)

# 8. Optional delta install + launch via Android CLI (with adb fallback)
if ($Deploy -and -not $Bundle) {
    $androidCli = @(
        (Join-Path $env:USERPROFILE "AppData\AndroidCLI\android.exe"),
        (Get-Command android -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source)
    ) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1

    if ($androidCli) {
        Write-Host "=== Deploying via Android CLI (delta install) ==="
        $instArgs = @("--sdk", $foundSdk, "install", "--apks", $dst, "--use-delta-install")
        if ($Device) { $instArgs += @("--device", $Device) }
        & $androidCli @instArgs
        if ($LASTEXITCODE -ne 0) {
            Write-Warning "android install failed, falling back to adb install -r..."
            $adbArgs = if ($Device) { @("-s", $Device, "install", "-r", $dst) } else { @("install", "-r", $dst) }
            & adb @adbArgs
            if ($LASTEXITCODE -ne 0) { throw "adb install failed" }
        }
        $runArgs = @("--sdk", $foundSdk, "run", "--apks", $dst, "--use-delta-install")
        if ($Device) { $runArgs += @("--device", $Device) }
        & $androidCli @runArgs
    } else {
        Write-Host "=== Deploying via adb install -r ==="
        $adbArgs = if ($Device) { @("-s", $Device, "install", "-r", $dst) } else { @("install", "-r", $dst) }
        & adb @adbArgs
        if ($LASTEXITCODE -ne 0) { throw "adb install failed" }
        $amArgs = if ($Device) { @("-s", $Device, "shell", "monkey", "-p", "studio.tymp.mobile", "1") } else { @("shell", "monkey", "-p", "studio.tymp.mobile", "1") }
        & adb @amArgs
    }
}

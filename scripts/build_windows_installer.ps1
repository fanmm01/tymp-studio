param(
    [string]$Version = "",
    [string]$StageDir = "",
    [string]$OutDir = "",
    [switch]$SkipBuild
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot

# 1. Auto-detect version from wails.json if not provided
if (-not $Version) {
    $wailsCfg = Get-Content (Join-Path $root "wails.json") -Raw | ConvertFrom-Json
    $Version = [string]$wailsCfg.info.productVersion
    if (-not $Version) { throw "Could not determine productVersion from wails.json" }
}

# Build 4-part Windows numeric version for VersionInfoVersion (e.g. 1.7.1 -> 1.7.1.0, 1.7.1.2 -> 1.7.1.2)
$cleanVer = ($Version -replace '^v', '') -replace '[-+].*$', ''
$verParts = @($cleanVer.Split('.') | Where-Object { $_ -match '^\d+$' })
while ($verParts.Count -lt 4) { $verParts += "0" }
$numericVer = ($verParts[0..3] -join '.')

if (-not $OutDir) {
    $OutDir = Join-Path $root "dist\v$Version"
}
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

# 2. Locate Inno Setup 6 compiler (ISCC.exe)
$isccCandidates = @(
    $env:INNO_SETUP_ISCC,
    (Get-Command ISCC.exe -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -ErrorAction SilentlyContinue),
    (Join-Path $env:LOCALAPPDATA "Programs\Inno Setup 6\ISCC.exe"),
    "C:\Program Files (x86)\Inno Setup 6\ISCC.exe",
    "C:\Program Files\Inno Setup 6\ISCC.exe",
    "D:\Program Files (x86)\Inno Setup 6\ISCC.exe",
    "D:\Program Files\Inno Setup 6\ISCC.exe"
)
$iscc = $isccCandidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
if (-not $iscc) {
    throw "Inno Setup 6 (ISCC.exe) not found. Install via: winget install --id JRSoftware.InnoSetup --exact --silent --scope user"
}
Write-Host "[ENV] ISCC = $iscc"

# 3. Prepare staging directory if not externally provided
$ownedStage = $false
if (-not $StageDir) {
    $StageDir = Join-Path $OutDir "_installer_stage"
    $ownedStage = $true
    if (Test-Path $StageDir) { Remove-Item -Recurse -Force $StageDir }
    New-Item -ItemType Directory -Force -Path (Join-Path $StageDir "core") | Out-Null
    New-Item -ItemType Directory -Force -Path (Join-Path $StageDir "svs_worker") | Out-Null
    New-Item -ItemType Directory -Force -Path (Join-Path $StageDir "audio_worker") | Out-Null

    Push-Location $root
    try {
        if (-not $SkipBuild) {
            Write-Host "=== Building Wails Desktop tymp-studio.exe (v$Version) ==="
            & wails build -skipbindings -s -nopackage
            if ($LASTEXITCODE -ne 0) { throw "wails build failed ($LASTEXITCODE)" }

            Write-Host "=== Building tymp-studio-server.exe & tymp-server.exe ==="
            $env:CGO_ENABLED = "0"; $env:GOOS = "windows"; $env:GOARCH = "amd64"
            & go build -tags server -trimpath -ldflags "-s -w" -o (Join-Path $StageDir "tymp-studio-server.exe") .
            if ($LASTEXITCODE -ne 0) { throw "tymp-studio-server build failed" }
            & go build -trimpath -ldflags "-s -w" -o (Join-Path $StageDir "tymp-server.exe") ./cmd/tymp-server
            if ($LASTEXITCODE -ne 0) { throw "tymp-server build failed" }
            Remove-Item Env:GOOS, Env:GOARCH, Env:CGO_ENABLED -ErrorAction SilentlyContinue
        } else {
            $srvBin = Join-Path $OutDir "tymp-server.exe"
            if (Test-Path $srvBin) { Copy-Item -Force $srvBin (Join-Path $StageDir "tymp-server.exe") }
            $studioSrv = Join-Path $root "dist\tymp-studio-server.exe"
            if (Test-Path $studioSrv) { Copy-Item -Force $studioSrv (Join-Path $StageDir "tymp-studio-server.exe") }
        }

        $desktopExe = Join-Path $root "build\bin\tymp-studio.exe"
        if (-not (Test-Path $desktopExe)) { throw "Missing $desktopExe (run without -SkipBuild first)" }
        Copy-Item -Force $desktopExe (Join-Path $StageDir "tymp-studio.exe")
        Copy-Item -Force (Join-Path $root "core\*.exe") (Join-Path $StageDir "core\")
        Copy-Item -Force (Join-Path $root "svs_worker\tymp_svs_worker.py") (Join-Path $StageDir "svs_worker\")
        Copy-Item -Force (Join-Path $root "svs_worker\requirements.txt") (Join-Path $StageDir "svs_worker\")
        Copy-Item -Force (Join-Path $root "audio_worker\tymp_audio_worker.py") (Join-Path $StageDir "audio_worker\")
        Copy-Item -Force (Join-Path $root "audio_worker\requirements.txt") (Join-Path $StageDir "audio_worker\")
        Copy-Item -Force (Join-Path $root "docs_rule.md") $StageDir
        Copy-Item -Force (Join-Path $root "README.md") $StageDir
        Copy-Item -Force (Join-Path $root "LICENSE") $StageDir
        Copy-Item -Force (Join-Path $root "THIRD_PARTY_NOTICES.md") $StageDir
    } finally {
        Pop-Location
    }
}

$outBase = "tymp-studio-v$Version-windows-amd64-setup"
$issPath = Join-Path $root "build\windows\installer\tymp-studio.iss"

Write-Host "=== Compiling Windows Setup Installer ($outBase.exe) ==="
& $iscc `
    "/DAppVersion=$Version" `
    "/DAppNumericVersion=$numericVer" `
    "/DRepoRoot=$root" `
    "/DStageDir=$StageDir" `
    "/DOutDir=$OutDir" `
    "/DOutBase=$outBase" `
    $issPath
if ($LASTEXITCODE -ne 0) { throw "ISCC compilation failed ($LASTEXITCODE)" }

$setupExe = Join-Path $OutDir "$outBase.exe"
if (-not (Test-Path $setupExe)) { throw "Expected installer not found: $setupExe" }

# Verify MZ header & compute SHA-256 companion file
$hdr = [System.IO.File]::ReadAllBytes($setupExe)[0..1]
if ($hdr[0] -ne 0x4D -or $hdr[1] -ne 0x5A) {
    throw "Installer PE MZ header check failed!"
}
$sha = (Get-FileHash -Algorithm SHA256 $setupExe).Hash.ToLower()
"$sha  $outBase.exe" | Set-Content -Path ($setupExe + ".sha256") -Encoding ASCII

if ($ownedStage -and (Test-Path $StageDir)) {
    Remove-Item -Recurse -Force $StageDir
}

$sizeMB = [math]::Round((Get-Item $setupExe).Length / 1MB, 2)
Write-Host "=== [OK] Installer: $setupExe ($sizeMB MB / $((Get-Item $setupExe).Length) bytes) ==="
Write-Host "=== [OK] SHA-256: $sha ($outBase.exe.sha256) ==="

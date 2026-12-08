<#
.SYNOPSIS
    Builds the lightweight, headless, long-term stable CLI backend `tymp-server`.
.DESCRIPTION
    Pure Go (`CGO_ENABLED=0`), zero Wails/GUI dependencies, zero embedded frontend assets.
    Supports cross-compiling to Linux (`amd64` / `arm64`) directly from Windows.
.EXAMPLE
    .\scripts\build_server_lite.ps1
    .\scripts\build_server_lite.ps1 -Target all
#>
param(
    [ValidateSet("host", "windows-amd64", "linux-amd64", "linux-arm64", "all")]
    [string]$Target = "host"
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$dist = Join-Path $root "dist"
New-Item -ItemType Directory -Force -Path $dist | Out-Null

function Build-One([string]$goos, [string]$goarch, [string]$outName) {
    $outPath = Join-Path $dist $outName
    Write-Host "=== Building $outName ($goos/$goarch, CGO_ENABLED=0) ==="
    $prevCgo = $env:CGO_ENABLED
    $prevOs = $env:GOOS
    $prevArch = $env:GOARCH
    try {
        $env:CGO_ENABLED = "0"
        $env:GOOS = $goos
        $env:GOARCH = $goarch
        Push-Location $root
        try {
            & go build -trimpath -ldflags "-s -w" -o $outPath ./cmd/tymp-server
            if ($LASTEXITCODE -ne 0) { throw "go build failed for $outName (exit $LASTEXITCODE)" }
        } finally {
            Pop-Location
        }
        $fi = Get-Item $outPath
        Write-Host ("  [OK] {0} ({1:N2} MB / {2:N0} bytes)" -f $fi.FullName, ($fi.Length / 1MB), $fi.Length)
    } finally {
        $env:CGO_ENABLED = $prevCgo
        $env:GOOS = $prevOs
        $env:GOARCH = $prevArch
    }
}

switch ($Target) {
    "host"          { Build-One "windows" "amd64" "tymp-server.exe" }
    "windows-amd64" { Build-One "windows" "amd64" "tymp-server.exe" }
    "linux-amd64"   { Build-One "linux"   "amd64" "tymp-server-linux-amd64" }
    "linux-arm64"   { Build-One "linux"   "arm64" "tymp-server-linux-arm64" }
    "all" {
        Build-One "windows" "amd64" "tymp-server.exe"
        Build-One "linux"   "amd64" "tymp-server-linux-amd64"
        Build-One "linux"   "arm64" "tymp-server-linux-arm64"
    }
}

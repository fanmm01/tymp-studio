param(
    [string]$EmsdkDir = "D:\emsdk",
    [switch]$DebugBuild
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$outDir = Join-Path $root "frontend\public\wasm"
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

$emsdkEnv = Join-Path $EmsdkDir "emsdk_env.bat"
if (-not (Test-Path $emsdkEnv)) {
    throw "Emscripten SDK not found at $emsdkEnv. Set -EmsdkDir to your emsdk directory."
}

$optFlag = if ($DebugBuild) { "-O1 -g2" } else { "-O2" }
$outJs = "frontend/public/wasm/tymp-core.js"
$exports = '["_tymp_wasm_parse_ast","_tymp_wasm_list_instruments","_tymp_wasm_export_musicxml","_tymp_wasm_export_svp","_tymp_wasm_import_musicxml","_tymp_wasm_run_tool","_tymp_wasm_new_score","_tymp_wasm_last_error","_tymp_wasm_free","_malloc","_free"]'
$runtime = '["UTF8ToString","stringToUTF8","lengthBytesUTF8","FS","getValue","HEAPU8"]'

# Write a short temporary .rsp file so cmd.exe never trips over quote escaping
$rspPath = Join-Path $env:TEMP "tymp_emcc.rsp"
@(
    "-std=c99"
    $optFlag
    "-Wall"
    "-Wextra"
    "-Wno-unused-function"
    "-DTYMP_LIB_MODE"
    "-DTYMP2SVP_NO_MAIN"
    "-Icore"
    "core/tympUtils.c"
    "core/tymp2musicXML.c"
    "core/tymp2svp.c"
    "core/musicxml2tymp.c"
    "core/tympTools.c"
    "core/newfileMaker_full0_1.c"
    "core/tymp_wasm_api.c"
    "-lm"
    "-sMODULARIZE=1"
    "-sEXPORT_ES6=1"
    "-sENVIRONMENT=worker,node"
    "-sALLOW_MEMORY_GROWTH=1"
    "-sINITIAL_MEMORY=16MB"
    "-sMAXIMUM_MEMORY=256MB"
    "-sSTACK_SIZE=2MB"
    "-sFORCE_FILESYSTEM=1"
    "-sEXPORTED_FUNCTIONS=$exports"
    "-sEXPORTED_RUNTIME_METHODS=$runtime"
    "-o"
    $outJs
) | Set-Content -Path $rspPath -Encoding ASCII

Push-Location $root
try {
    Write-Host "=== Building pure ISO C99 WASM core (frontend/public/wasm/tymp-core.wasm) ==="
    & cmd.exe /c "call `"$emsdkEnv`" >nul 2>&1 & emcc @`"$rspPath`" 2>&1"
    if ($LASTEXITCODE -ne 0) {
        throw "emcc build failed with exit code $LASTEXITCODE"
    }
    $wasmFile = Get-Item (Join-Path $outDir "tymp-core.wasm")
    $jsFile = Get-Item (Join-Path $outDir "tymp-core.js")
    Write-Host ("  [OK] tymp-core.wasm : {0:N0} bytes ({1:N1} KB)" -f $wasmFile.Length, ($wasmFile.Length / 1024))
    Write-Host ("  [OK] tymp-core.js   : {0:N0} bytes ({1:N1} KB)" -f $jsFile.Length, ($jsFile.Length / 1024))
} finally {
    Remove-Item -Force -ErrorAction SilentlyContinue $rspPath
    Pop-Location
}

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$core = Join-Path $root "core"

if (Test-Path "D:\mingw64\bin\gcc.exe") {
    $env:PATH = "D:\mingw64\bin;" + $env:PATH
}

function Invoke-Gcc {
    param([string]$Label, [string]$ArgsStr)
    Write-Host "=== Building $Label ==="
    cmd /c "gcc $ArgsStr 2>&1"
    if ($LASTEXITCODE -ne 0) {
        throw "Build failed for $Label (exit $LASTEXITCODE)"
    }
    Write-Host "  [OK] $Label"
}

Push-Location $root
try {
    Invoke-Gcc "tymp2musicxml.exe" "-std=c99 -O2 -Icore -Wall -Wextra -Wno-stringop-truncation core/tympUtils.c core/tymp2musicXML.c -o core/tymp2musicxml.exe -lm"
    Invoke-Gcc "musicxml2tymp.exe" "-std=c99 -O2 -Icore -Wall -Wextra -Wno-stringop-truncation core/tympUtils.c core/musicxml2tymp.c -o core/musicxml2tymp.exe -lm"
    Invoke-Gcc "newfileMaker_full0_1.exe" "-std=c99 -O2 -Icore -Wall -Wextra -Wno-stringop-truncation core/newfileMaker_full0_1.c -o core/newfileMaker_full0_1.exe"
    Invoke-Gcc "tympTools.exe" "-std=c99 -O2 -Icore -Wall -Wextra -Wno-stringop-truncation core/tympTools.c -o core/tympTools.exe"
    if (Test-Path (Join-Path $core "tymp2svp.c")) {
        Invoke-Gcc "tymp2svp.exe" "-std=c99 -O2 -Icore -Wall -Wextra -Wno-stringop-truncation -DTYMP_LIB_MODE core/tympUtils.c core/tymp2musicXML.c core/tymp2svp.c -o core/tymp2svp.exe -lm"
    }
} finally {
    Pop-Location
}
Write-Host "All C core binaries built successfully with 0 errors."

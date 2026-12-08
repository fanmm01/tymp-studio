param(
    [string]$SourceRoot = "d:\Datastruct\luoguc"
)
$ErrorActionPreference = "Stop"
$dst = Join-Path $PSScriptRoot "..\core"

Write-Host "Syncing base C core files from $SourceRoot -> $dst"
Write-Warning "Note: core/tymp2musicXML.c and core/tympImpl.h contain Tymp Studio extensions (-json-ast, -daemon, TYMP_LIB_MODE). Review git diff after syncing!"

Copy-Item (Join-Path $SourceRoot "instruments.h") $dst -Force
foreach ($f in @("tymp.h","tympImpl.h","tymp_internal.h","tympUtils.c","tymp2musicXML.c","musicxml2tymp.c","newfileMaker_full0_1.c","tympTools.c")) {
    $src = Join-Path $SourceRoot "srcs\$f"
    if (Test-Path $src) {
        Copy-Item $src $dst -Force
        Write-Host "  copied $f"
    }
}
Write-Host "Sync complete. Run 'git diff core/' to preserve Tymp Studio extensions."

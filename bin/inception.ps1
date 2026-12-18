# INCEPTION PowerShell launcher
$ErrorActionPreference = "Stop"
& bun (Join-Path $PSScriptRoot "inception.mjs") @args
exit $LASTEXITCODE

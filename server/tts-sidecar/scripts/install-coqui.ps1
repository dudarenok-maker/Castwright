# install-coqui.ps1 -- thin Windows wrapper around install-coqui.mjs.
#
# The real installer is cross-platform Node ESM (install-coqui.mjs) per the
# deployer-spread convention, and it is what the in-app installer (Admin ->
# Model Manager) spawns. This wrapper only keeps a discoverable .ps1 entry point
# for scripted/offline setups, so there is ONE installer: it pip-installs
# coqui-tts, verifies the clone path, and pre-fetches the XTTS v2 weights
# (download only, never constructing the model; a failed pre-fetch is a WARN,
# not a FAIL, and the weights then download on first load) into the lib's
# DEFAULT user-data dir. That default dir is where the sidecar runtime and
# server/src/tts/coqui-install-detect.ts look, so no TTS_HOME or target-dir
# override is offered: pointing it elsewhere pre-fetches into a directory the
# runtime ignores. Arguments (e.g. --extras-only) are forwarded to node.
#
# ASCII-only per repo convention (Windows PowerShell 5.1 reads UTF-8 without
# BOM as Win-1252 and mojibakes em-dashes/smart-quotes).

[CmdletBinding()]
param(
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$Forward
)

$ErrorActionPreference = 'Stop'

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $ScriptDir) {
    $ScriptDir = (Get-Location).Path
}
$Mjs = Join-Path $ScriptDir 'install-coqui.mjs'

$node = (Get-Command node -ErrorAction SilentlyContinue)
if (-not $node) {
    Write-Host "[install-coqui] FAIL: 'node' is not on PATH. Install Node 20.6+ first."
    exit 1
}

Write-Host "[install-coqui] Forwarding to: node `"$Mjs`" $Forward"
& node $Mjs @Forward
exit $LASTEXITCODE

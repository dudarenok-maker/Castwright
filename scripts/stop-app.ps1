#requires -Version 5.1
# Stop everything started by start-app.ps1. Reads .run\*.pid, kills the
# whole process tree (taskkill /T — npm.cmd shims spawn node children),
# then sweeps any orphaned listeners on this checkout's own configured
# ports (#2632 N39; never a different checkout's).

$ErrorActionPreference = "Continue"

$repoRoot = Resolve-Path (Join-Path $PSScriptRoot "..")
Set-Location $repoRoot

Import-Module (Join-Path $PSScriptRoot "lib\log-utils.psm1") -Force
Import-Module (Join-Path $PSScriptRoot "lib\sidecar-sweep-port.psm1") -Force

# Mirror server/src/app-dirs.ts's resolveRunDir(): honour APP_RUN_DIR (the
# versioned-install layout, fs-1) so this sweep looks in the SAME .run\ the
# server actually wrote its owner note to, rather than always
# <repoRoot>\.run (#2632 N29). Resolve-RunDir (log-utils.psm1) is a lexical
# resolve, not a filesystem lookup — see its own comment (#2632 N35): the
# non-existent-path case is exactly the routine one this script must not
# silently no-op on. start-app.ps1 uses the SAME helper so the two agree.
# #5772 -- a versioned install's app may have written its pid files to either
# <install>\.run (launch.mjs) or <release>\.run (start:prod), so stop looks in
# both (Resolve-StopRunDirs); start-app.ps1 keeps the single-dir Resolve-RunDir.
$runDirs = @(Resolve-StopRunDirs -RepoRoot $repoRoot -AppRunDir $env:APP_RUN_DIR)
$runDir = $runDirs[0]
$serverEnvPath = Join-Path $repoRoot "server\.env"
$envLocalPath = Join-Path $repoRoot ".env.local"

function Write-Status($msg) { try { Write-Host $msg } catch {} }

$names = @("frontend", "server", "tts")
$killedAny = $false
$failedAny = $false

foreach ($dir in $runDirs) {
foreach ($name in $names) {
    $pidPath = Join-Path $dir "$name.pid"
    if (-not (Test-Path $pidPath)) { continue }
    $raw = (Get-Content $pidPath -Raw -ErrorAction SilentlyContinue).Trim()
    $procId = 0
    $parsed = [int]::TryParse($raw, [ref]$procId)
    # Judge identity BEFORE the file goes (#4054): a stale pid file's number may
    # now belong to an unrelated process; never taskkill /T /F that.
    $owner = if ($parsed) { Test-PidFileOwnsProcess -ProcessId $procId -PidFilePath $pidPath } else { 'unknown' }
    Remove-Item $pidPath -Force -ErrorAction SilentlyContinue
    if (-not $parsed) { continue }
    if ($owner -eq 'reused') {
        Write-Status "[SKIP] $name pid=$procId was started after its pid file was written (pid reused by another process); not killing it"
        continue
    }
    # taskkill /T /F, judged by LIVENESS not by taskkill's exit code (E104:
    # /T exits 128 on a tree that is in fact gone) — see
    # Stop-ProcessTreeByLiveness in lib\log-utils.psm1.
    switch (Stop-ProcessTreeByLiveness -ProcessId $procId) {
        'killed' {
            Write-Status "[STOP] $name pid=$procId"
            $killedAny = $true
        }
        'gone' { Write-Status "[GONE] $name pid=$procId (already exited)" }
        default {
            Write-Status "[WARN] $name pid=$procId could not be stopped (still running)"
            $failedAny = $true
        }
    }
}
}

# The TTS port is per-checkout since #2632 (LOCAL_TTS_PORT); Get-PortsToSweep
# reads the ACTUAL owned port from .run\tts.owner.<port>.json when a sidecar has
# claimed one, falling back to what this checkout's own server\.env / shell
# environment CONFIGURE LOCAL_TTS_PORT to (not necessarily the port a
# sidecar is actually bound to right now) — never assuming 9000, which would
# force-kill a DIFFERENT checkout's sidecar from a worktree (#2632 N27/N29).
# When neither source yields a port, skip sweeping the TTS port entirely
# rather than guessing 9000.
#
# #2632 N39 — the frontend/server base ports need the SAME per-checkout
# discipline: :5173/:8080 are only safe to sweep for the checkout actually
# configured for them. Get-ConfiguredVitePort/-ServerPort read this
# checkout's own .env.local/server\.env (wt-new.mjs writes both per
# worktree); when either is unconfigured (a hand-edited primary checkout),
# it drops OUT of the sweep list entirely rather than falling back to the
# primary's :5173/:8080 — those two literals used to force-kill the primary
# checkout's Vite and server from any worktree running `npm run dev`.
#
# :8443 (LAN HTTPS) is deliberately NOT swept, for the same reason and one
# more on top of it. It used to be a blind literal — the exact hazard this
# fix exists to close, since wt-new.mjs never offsets it per worktree. Unlike
# PORT/VITE_PORT, config alone can't establish ownership of it even when
# THIS checkout's own server\.env sets LAN_HTTPS=1: dev mode never rebinds
# (autoRebind is NODE_ENV=production-gated, index.ts:430, and dev never sets
# that), so if a rebind-free process is genuinely listening on :8443 when a
# SECOND checkout also configured for LAN_HTTPS never got that far — dev mode
# exits with an actionable EADDRINUSE message instead of silently rebinding
# (crash-logging.ts) — "my config says LAN_HTTPS=1" does not mean "the
# process holding :8443 right now is mine"; it only means I would have been
# the one holding it had I won the race. The server does now write an owner
# marker for the port it actually bound (#3264, .run\server.owner.<port>.json,
# like .run\tts.owner.<port>.json for the sidecar), but this sweep does not read
# it: the marker names the PID the taskkill loop above already reaped, so it
# identifies nothing live at sweep time — only the PID start-app.ps1 wrote is
# authoritative.
# Killing nothing is safer than guessing whose :8443 it is.
$vitePort = Get-ConfiguredVitePort -EnvLocalPath $envLocalPath
$serverPort = Get-ConfiguredServerPort -ServerEnvPath $serverEnvPath
$basePorts = @()
if ($serverPort) { $basePorts = @($serverPort) + $basePorts }
if ($vitePort) { $basePorts = @($vitePort) + $basePorts }
# @(...) so an empty result stays an empty array: a bare `$ports = @()` return
# unrolls to $null, which fails Get-StopSummaryMessage's Mandatory -Ports binding.
$ports = @(Get-PortsToSweep -BasePorts $basePorts -RunDir $runDir -ServerEnvPath $serverEnvPath)
# A versioned install has a second run dir; its sidecar owner note names a port too.
foreach ($dir in $runDirs | Select-Object -Skip 1) {
    $ports = @($ports + @(Get-PortsToSweep -BasePorts @() -RunDir $dir -ServerEnvPath $serverEnvPath) | Select-Object -Unique)
}
$sweepIncomplete = $false
if ($ports) {
    $conns = Get-NetTCPConnection -LocalPort $ports -State Listen -ErrorAction SilentlyContinue
    if ($conns) {
        foreach ($c in $conns) {
            try {
                Stop-Process -Id $c.OwningProcess -Force -ErrorAction Stop
                Write-Status "[SWEEP] killed pid=$($c.OwningProcess) on :$($c.LocalPort)"
                $killedAny = $true
            } catch {
                Write-Status "[SWEEP] could not kill pid=$($c.OwningProcess) on :$($c.LocalPort): $($_.Exception.Message)"
                $sweepIncomplete = $true
            }
        }
    }
}

# #3264 — taskkill /T /F never runs the server's own shutdown release, so its
# owner marker (server.owner.<port>.json) outlives it. Drop the markers of dead
# processes now, via the same helper stop-app.mjs uses; one whose pid is alive
# is never touched. Best-effort: a stop without node on PATH still stops.
foreach ($dir in $runDirs) {
    try {
        $ownerLib = (New-Object System.Uri (Join-Path $PSScriptRoot "lib\server-owner.mjs")).AbsoluteUri
        & node --input-type=module -e 'const [m, d] = process.argv.slice(1); (await import(m)).pruneDeadServerOwners(d)' $ownerLib $dir 2>&1 | Out-Null
    } catch {}
}

# #2632 N53 — a denied sweep-kill, or zero ports resolved for this
# checkout, must not both read as the same "[OK] nothing to stop" claim.
# See Get-StopSummaryMessage's own comment.
$summary = Get-StopSummaryMessage -KilledAny $killedAny -SweepIncomplete ($sweepIncomplete -or $failedAny) -Ports $ports
if ($summary) { Write-Status $summary }
exit 0

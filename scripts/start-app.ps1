#requires -Version 5.1
# Start the audiobook app: frontend (Vite) and server (Express) — both
# backgrounded, logs in logs\*.log, PIDs tracked in .run\*.pid.
# Idempotent: re-running while alive just re-opens the browser.
#
# Plan 43: the TTS sidecar (uvicorn :9000) is no longer launched from here.
# The Node server spawns it as a child process at app.listen time, gated
# on the user's `autoStartSidecar` preference (default true). Its PID
# still lands in .run\tts.pid so stop-app.ps1 reaps it the same way.

$ErrorActionPreference = "Stop"

Import-Module (Join-Path $PSScriptRoot "lib\log-utils.psm1") -Force
Import-Module (Join-Path $PSScriptRoot "lib\sidecar-sweep-port.psm1") -Force

# --- Layout ---------------------------------------------------------------
$repoRoot = Resolve-Path (Join-Path $PSScriptRoot "..")
Set-Location $repoRoot
# Honour APP_RUN_DIR (fs-1's versioned-install layout) via the SAME lexical
# resolve stop-app.ps1 uses (Resolve-RunDir, log-utils.psm1) — #2632 N35:
# this used to be hardcoded to <repoRoot>\.run regardless of APP_RUN_DIR,
# so a versioned install with APP_RUN_DIR set wrote PIDs here while
# stop-app.ps1 looked in the shared APP_RUN_DIR, and `npm run stop` silently
# stopped nothing.
$runDir  = Resolve-RunDir -RepoRoot $repoRoot -AppRunDir $env:APP_RUN_DIR
$logDir  = Join-Path $repoRoot "logs"
New-Item -ItemType Directory -Force -Path $runDir | Out-Null
New-Item -ItemType Directory -Force -Path $logDir | Out-Null

$failMarker = Join-Path $logDir "start-failed.txt"
if (Test-Path $failMarker) { Remove-Item $failMarker -Force }

function Write-Status($msg) {
    # Host-safe: only write if a real console is attached.
    try { Write-Host $msg } catch {}
}

# Brand banner (the npm package echo can't be suppressed from inside the script
# on the `npm start` path, so lead with Castwright).
$pkgVersion = (Get-Content (Join-Path $repoRoot "package.json") -Raw | ConvertFrom-Json).version
Write-Status "`nCastwright v$pkgVersion — Any book, performed by a full cast.`n"

function Fail($msg) {
    $msg | Out-File -FilePath $failMarker -Encoding utf8 -Append
    Write-Status "[FAIL] $msg"
    exit 1
}

# --- LAN mode (companion app, plan 188) -----------------------------------
# LAN_HTTPS=1 (server/.env or the shell environment; unset reads as NODE_ENV=production,
# like isLanHttpsEnabled()) makes the Node server bind HTTPS on LAN_HTTPS_PORT
# (default 8443) / 0.0.0.0 (see server/src/index.ts + bind-host.ts). Mirror that
# here so `npm start` brings up the matching LAN dev stack instead of
# false-failing the health-wait on PORT: the server moves to LAN_HTTPS_PORT and
# Vite runs HTTPS (vite-plugin-mkcert) bound to all interfaces — exactly what
# `npm run dev:lan` does explicitly. LAN mode takes effect only when BOTH mkcert
# cert files exist (<runDir>/certs/lan-cert.pem + lan-key.pem); requested but
# cert-less, the server serves plain HTTP on PORT, so this launcher does too
# (mirrors server/src/index.ts and start-app-prod.mjs resolveLaunchTarget). Vite's /api proxy target is resolved
# separately in vite.config.ts (VITE_API_PORT, then PORT, from the ROOT env files;
# 8443 when LAN, 8080 otherwise) and is checked against the server port below.
$serverEnvPath = Join-Path $repoRoot "server\.env"
$lanEntry = Get-ConfiguredEnvEntry -Key 'LAN_HTTPS' -EnvPath $serverEnvPath
if ($null -ne $lanEntry) {
    $lanRequested = ($lanEntry.Value -eq '1')
    $lanSource = "LAN_HTTPS=1 from $($lanEntry.Source)"
} else {
    # Unset LAN_HTTPS: the server reads it as NODE_ENV === 'production'
    # (isLanHttpsEnabled, server/src/routes/export-lan.ts) -- same reader, same precedence,
    # and a case-SENSITIVE compare (-ceq): NODE_ENV=Production is not production to the server.
    $nodeEnvEntry = Get-ConfiguredEnvEntry -Key 'NODE_ENV' -EnvPath $serverEnvPath
    $lanRequested = ($null -ne $nodeEnvEntry) -and ($nodeEnvEntry.Value -ceq 'production')
    $lanSource = if ($lanRequested) { "NODE_ENV=$($nodeEnvEntry.Value) from $($nodeEnvEntry.Source)" } else { $null }
}
$certDir = Join-Path $runDir 'certs'
$certsPresent = (Test-Path -LiteralPath (Join-Path $certDir 'lan-cert.pem') -PathType Leaf) -and
                (Test-Path -LiteralPath (Join-Path $certDir 'lan-key.pem') -PathType Leaf)
$lanHttps = $lanRequested -and $certsPresent
# #5785: wait on the ports the server and Vite really bind (PORT / LAN_HTTPS_PORT
# from server/.env, VITE_PORT from Vite's env-file chain — a port-slot worktree
# moves them), falling back to 8080 / 8443 / 5173. Same reader stop-app.ps1 sweeps by.
$appPorts = Resolve-AppPorts -ServerEnvPath $serverEnvPath -ViteEnvDir $repoRoot -LanHttps $lanHttps
$serverPort = $appPorts.Server
$frontendPort = $appPorts.Frontend
if ($lanRequested -and -not $certsPresent) {
    Write-Status "[WARN] LAN HTTPS requested ($lanSource) but no mkcert certs in $certDir -- serving plain HTTP on :$serverPort; by default (no BIND_HOST or HOST set) only this computer can reach it. Run 'npm run install:cert-mobile' to enable LAN HTTPS."
}
# vite.config.ts points Vite's /api proxy at VITE_API_PORT ?? PORT from the root
# env files and this shell (never server/.env's PORT or LAN_HTTPS_PORT), over
# https when VITE_HTTPS=1 reaches it. If that is not the port and scheme the
# server will bind, every /api call from the UI would be refused (or reach
# another checkout's server), so refuse to start rather than report READY. The
# message names the variable and file (or shell) that actually won.
if ($appPorts.ApiProxy -ne $serverPort -or $appPorts.ApiProxyHttps -ne $lanHttps) {
    Fail (Get-ApiProxyMismatchMessage -AppPorts $appPorts -LanHttps $lanHttps)
}
$frontendArgs = if ($lanHttps) { @("run", "dev:frontend", "--", "--host", "0.0.0.0") } else { @("run", "dev:frontend") }
if ($lanHttps) {
    # Read by vite.config.ts (useHttps) — inherited by the Start-Process children.
    $env:VITE_HTTPS = "1"
    Write-Status "[LAN] $lanSource — LAN dev stack: server HTTPS :$serverPort, Vite HTTPS all-interface :$frontendPort"
}

# --- Service definitions --------------------------------------------------
$services = @(
    @{
        Name      = "frontend"
        Port      = $frontendPort
        FilePath  = "npm.cmd"
        ArgList   = $frontendArgs
        WorkDir   = $repoRoot
    },
    @{
        Name      = "server"
        Port      = $serverPort
        FilePath  = "npm.cmd"
        ArgList   = @("run", "dev:server")
        WorkDir   = $repoRoot
    }
)

# Plan 43: the TTS venv preflight used to live here. It's been removed
# because Node now owns the sidecar spawn — when the user's
# `autoStartSidecar` preference is off, a missing venv is irrelevant;
# when it's on, Node's child process exits non-zero and the failure
# surfaces via /api/sidecar/health and logs/tts.err.log. Hard-failing
# the whole stack here would punish users who deliberately disabled
# auto-start.

# --- Preflight: ffmpeg required for chapter-audio MP3 encoding ------------
# generation.ts pipes PCM through `ffmpeg -c:a libmp3lame -q:a 2` at chapter
# boundaries. Without it, every chapter generation rejects at the encode
# step. Fail fast at start-up with an actionable install hint rather than
# surfacing as a cryptic ffmpeg-spawn ENOENT mid-stream.
if (-not (Get-Command ffmpeg -ErrorAction SilentlyContinue)) {
    Fail @"
ffmpeg not found on PATH.

The server encodes chapter audio to MP3 (LAME VBR V2) via the system
ffmpeg binary. Install it once and restart this shell:

  winget install Gyan.FFmpeg

(Then close + reopen PowerShell so the updated PATH is picked up.)
"@
}

# --- Idempotency: a service is "alive" iff something is listening on its
# port. PIDs are unreliable: npm.cmd is a shim that exits after spawning
# node, so the recorded parent PID dies seconds after launch even though
# the real Vite/tsx node child keeps listening.
function Test-PortListening($port) {
    $null -ne (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)
}

# Probe /api/health on a listening server and return the parsed JSON object,
# or $null if the request fails or returns no body. Uses curl.exe (-sk) so it
# works on PS 5.1 and handles the self-signed LAN HTTPS cert (-k).
function Get-ServedHealth($port, $useHttps) {
    $scheme = if ($useHttps) { 'https' } else { 'http' }
    try {
        $json = & curl.exe -sk --max-time 4 "${scheme}://localhost:$port/api/health"
        if ([string]::IsNullOrWhiteSpace($json)) { return $null }
        return $json | ConvertFrom-Json
    } catch { return $null }
}

# vite >= 8.4.0 leaves node_modules\.vite\lock\*.json behind after a
# taskkill /T /F and then refuses to start. Drop every lock whose PID is not a
# live node process (port-independent; see scripts/clear-stale-vite-lock.mjs).
# Best-effort: a failure here must not stop the launch.
try { & node (Join-Path $PSScriptRoot "clear-stale-vite-lock.mjs") | Out-Null } catch {}

$toStart = @()
foreach ($svc in $services) {
    $pidPath = Join-Path $runDir "$($svc.Name).pid"
    $portBusy = Test-PortListening $svc.Port
    if ($portBusy) {
        if ($svc.Name -eq 'server') {
            $h = Get-ServedHealth $svc.Port $lanHttps
            if ($null -eq $h) {
                Fail "Port :$($svc.Port) is occupied by a process that does not answer /api/health — likely a stale or foreign server. Stop it (npm run stop) and retry."
            }
            if ($h.configLoad -and -not $h.configLoad.envLoaded) {
                Write-Status "[WARN] server on :$($svc.Port) is running WITHOUT server/.env (cwd=$($h.configLoad.cwd)) — it is on DEFAULTS. Stop it and relaunch so server/.env loads."
            }
        }
        Write-Status "[SKIP] $($svc.Name) already listening on :$($svc.Port)"
    } else {
        if (Test-Path $pidPath) { Remove-Item $pidPath -Force }
        $toStart += $svc
    }
}

# --- Spawn missing services ----------------------------------------------
# Track actual log paths per service — New-FreshLog may rotate to a
# timestamped sibling when OneDrive/AV still hold the canonical name open,
# and the failure-tail block below needs to read the path we actually used.
$logPaths = @{}
foreach ($svc in $toStart) {
    $outRequested = Join-Path $logDir "$($svc.Name).log"
    $errRequested = Join-Path $logDir "$($svc.Name).err.log"
    $outLog = New-FreshLog -Path $outRequested
    $errLog = New-FreshLog -Path $errRequested
    if ($outLog -ne $outRequested) {
        Write-Status "[ROTATE] $(Split-Path -Leaf $outRequested) locked; writing to $(Split-Path -Leaf $outLog)"
    }
    if ($errLog -ne $errRequested) {
        Write-Status "[ROTATE] $(Split-Path -Leaf $errRequested) locked; writing to $(Split-Path -Leaf $errLog)"
    }
    $logPaths[$svc.Name] = @{ Out = $outLog; Err = $errLog }

    $proc = Start-Process -FilePath $svc.FilePath `
        -ArgumentList $svc.ArgList `
        -WorkingDirectory $svc.WorkDir `
        -RedirectStandardOutput $outLog `
        -RedirectStandardError  $errLog `
        -WindowStyle Hidden `
        -PassThru

    $proc.Id | Out-File -FilePath (Join-Path $runDir "$($svc.Name).pid") -Encoding ascii
    $logName = Split-Path -Leaf $outLog
    Write-Status "[START] $($svc.Name) pid=$($proc.Id) -> logs\$logName"
}

# --- Health-wait: poll until each port is listening. Test-PortListening
# (defined above) reads the kernel TCP socket table, so it works regardless
# of whether the service binds to 127.0.0.1, ::1, or both. Vite is now
# pinned to 127.0.0.1 in vite.config.ts (host: '127.0.0.1') so Chrome's
# IPv4-first resolution of "localhost" connects immediately; the IPv6/IPv4
# probe-agnosticism here is belt-and-braces in case that ever changes.

# Port-readiness covers the frontend and server only (the resolved ports, #5785).
# The TTS sidecar (:9000) is now spawned by the Node server itself (plan 43), so
# its readiness is decoupled from this gate — /api/sidecar/health will
# show green once Node finishes warming Kokoro, which we don't block on.
# 60s is generous for fresh npm install + tsx warm-up.
$timeoutSec = 60
$deadline   = (Get-Date).AddSeconds($timeoutSec)
$pending    = @($services | ForEach-Object { $_.Name })
$ready      = @{}

while ($pending.Count -gt 0 -and (Get-Date) -lt $deadline) {
    foreach ($name in @($pending)) {
        $svc = $services | Where-Object { $_.Name -eq $name } | Select-Object -First 1
        if (Test-PortListening $svc.Port) {
            $ready[$name] = $true
            $pending = @($pending | Where-Object { $_ -ne $name })
            Write-Status "[OK] $name on :$($svc.Port)"
        }
    }
    if ($pending.Count -gt 0) { Start-Sleep -Milliseconds 750 }
}

if ($pending.Count -gt 0) {
    $detail = foreach ($name in $pending) {
        $errLog = if ($logPaths.ContainsKey($name)) {
            $logPaths[$name].Err
        } else {
            Join-Path $logDir "$name.err.log"
        }
        $tail   = if (Test-Path $errLog) {
            (Get-Content $errLog -Tail 20 -ErrorAction SilentlyContinue) -join "`n"
        } else { "(no err log)" }
        "--- $name (port not listening) ---`n$tail`n"
    }
    Fail ("Services did not come up within $timeoutSec s: $($pending -join ', ')`n`n" + ($detail -join "`n"))
}

# --- Browser opens itself ------------------------------------------------
# Vite's `server.open = true` (vite.config.ts) launches the default browser
# at http://localhost:<VITE_PORT>/ the moment dev:frontend is listening. We used to
# *also* call Start-Process URL here, which surfaced as two Chrome tabs on
# every start. The script-side launcher is gone; Vite is the single opener.
$readyProto = if ($lanHttps) { "https" } else { "http" }
Write-Status "[READY] ${readyProto}://localhost:${frontendPort}/ (stop with stop-app.bat)"

# Best-effort cleanup of stale rotated logs from past locked-start cycles.
# Canonical `<name>.log` / `<name>.err.log` are preserved; only timestamped
# siblings older than 7 days are pruned.
Remove-OldRotatedLogs -Dir $logDir -MaxAgeDays 7

exit 0

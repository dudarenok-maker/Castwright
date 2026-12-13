#requires -Version 5.1
# Shared log helpers for the start/stop scripts. Extracted into a module so
# Pester can exercise them without running the full startup sequence.

# Truncate a log so this run starts clean. If the file is locked — OneDrive
# holds recently-modified files open for cloud sync, AV scanners can do the
# same — rotate to a timestamped sibling and return that path instead so
# Start-Process redirection still succeeds.
function New-FreshLog {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]
        [string] $Path
    )
    try {
        Set-Content -Path $Path -Value "" -Encoding utf8 -ErrorAction Stop
        return $Path
    } catch {
        $dir   = Split-Path -Parent $Path
        $base  = [System.IO.Path]::GetFileNameWithoutExtension($Path)
        $ext   = [System.IO.Path]::GetExtension($Path)
        $stamp = (Get-Date).ToString("yyyyMMdd-HHmmss")
        $rotated = Join-Path $dir "$base.$stamp$ext"
        Set-Content -Path $rotated -Value "" -Encoding utf8
        return $rotated
    }
}

# Delete rotated `<name>.YYYYMMDD-HHMMSS.log` files older than MaxAgeDays.
# Canonical (untimestamped) logs like `tts.log` and `tts.err.log` are left
# alone regardless of age — only the timestamped siblings are pruned.
# Failures are swallowed: cleanup is best-effort and must not abort startup.
function Remove-OldRotatedLogs {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]
        [string] $Dir,
        [int]    $MaxAgeDays = 7
    )
    if (-not (Test-Path $Dir)) { return }
    $cutoff  = (Get-Date).AddDays(-$MaxAgeDays)
    $pattern = '\.\d{8}-\d{6}$'
    Get-ChildItem -Path $Dir -File -Filter "*.log" -ErrorAction SilentlyContinue |
        Where-Object { $_.BaseName -match $pattern -and $_.LastWriteTime -lt $cutoff } |
        ForEach-Object {
            try { Remove-Item -LiteralPath $_.FullName -Force -ErrorAction Stop }
            catch { }
        }
}

# Lexical run-dir resolution mirroring server/src/app-dirs.ts's
# resolveRunDir(): honour APP_RUN_DIR (fs-1's versioned-install layout) with
# a PURELY LEXICAL resolve — never touch the filesystem, never require the
# path to exist. `Resolve-Path` is the wrong tool here (#2632 N35): it's a
# filesystem lookup that returns $null (silently, under
# $ErrorActionPreference = "Continue") for a path that doesn't exist yet —
# e.g. a versioned install before its first launch, or autoStartSidecar off
# so nothing has mkdir'd .run/ yet — which collapses every downstream
# consumer to a binding error and makes stop-app.ps1 report "[OK] nothing to
# stop" while everything is still running. GetUnresolvedProviderPathFromPSPath
# resolves relative paths against the current location (set via
# Set-Location $RepoRoot below) exactly like Node's path.resolve() resolves
# against process.cwd() — same semantics, no filesystem round-trip.
function Resolve-RunDir {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]
        [string] $RepoRoot,
        [string] $AppRunDir
    )
    if ($AppRunDir) {
        return $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($AppRunDir)
    }
    return Join-Path $RepoRoot ".run"
}

# #5772 -- stop-only sibling of Resolve-RunDir (which start-app.ps1 writes
# through, so it must stay single-dir). Mirrors resolveRunDirs() in
# scripts/stop-app.mjs: with APP_RUN_DIR set, only that dir; otherwise, when
# RepoRoot is a versioned install's releases/vX.Y.Z folder beside an
# install-root launch.mjs, BOTH <install>/.run (launch.mjs writes there) and the
# release's own .run (`npm run start:prod` from that folder writes there);
# otherwise <RepoRoot>/.run. Lexical like Resolve-RunDir; only launch.mjs is probed.
function Resolve-StopRunDirs {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]
        [string] $RepoRoot,
        [string] $AppRunDir
    )
    if ($AppRunDir) {
        return @($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($AppRunDir))
    }
    $own = Join-Path $RepoRoot ".run"
    $releasesDir = Split-Path -Parent $RepoRoot
    if ($releasesDir -and (Split-Path -Leaf $releasesDir) -eq 'releases') {
        $installRoot = Split-Path -Parent $releasesDir
        if ($installRoot -and (Test-Path -LiteralPath (Join-Path $installRoot "launch.mjs"))) {
            return @((Join-Path $installRoot ".run"), $own)
        }
    }
    return @($own)
}

function Test-ProcessAlive {
    param([Parameter(Mandatory)][int]$ProcessId)
    return $null -ne (Get-Process -Id $ProcessId -ErrorAction SilentlyContinue)
}

# Kill one pid's process tree and classify the outcome by LIVENESS, never by
# taskkill's exit code (E104: `taskkill /T` exits nonzero — 128 on Windows —
# when a child had already exited mid-walk even though the whole tree IS gone;
# PR #3404 review pass 3). Mirrors scripts/stop-app.mjs's killTree: probe
# BEFORE the kill (so "already exited" is told apart from "we killed it"), then
# wait up to -GraceMs for the pid to actually exit.
#
# Returns 'gone' (dead before the call; no kill attempted), 'killed' (alive
# beforehand, confirmed dead now) or 'failed' (still alive after the grace).
# -KillAction is injectable purely for testing.
function Stop-ProcessTreeByLiveness {
    param(
        [Parameter(Mandatory)][int]$ProcessId,
        [scriptblock]$KillAction = { param($p) & taskkill /PID $p /T /F *> $null },
        [int]$GraceMs = 5000,
        [int]$PollMs = 100
    )
    if (-not (Test-ProcessAlive -ProcessId $ProcessId)) { return 'gone' }
    try { & $KillAction $ProcessId } catch { }
    $deadline = [DateTime]::UtcNow.AddMilliseconds($GraceMs)
    while ($true) {
        if (-not (Test-ProcessAlive -ProcessId $ProcessId)) { return 'killed' }
        if ([DateTime]::UtcNow -ge $deadline) { return 'failed' }
        Start-Sleep -Milliseconds $PollMs
    }
}

# #4054 — does the process now holding a pid-file's pid still look like the one
# that wrote it? A pid file outlives its process after a crash or a reboot and
# Windows reuses pids, so stop-app.ps1 used to taskkill /T /F whatever unrelated
# process had inherited the number. A process that wrote the file STARTED before
# the write; one that started later than the file (beyond -SlackSec) is a
# different process wearing the same pid. Returns 'match', 'reused' (younger than
# the file; the caller must not kill it) or 'unknown' (no such process -- nothing
# to kill -- or a start time that cannot be read, which keeps the old behaviour).
function Test-PidFileOwnsProcess {
    param(
        [Parameter(Mandatory)][int]$ProcessId,
        [Parameter(Mandatory)][string]$PidFilePath,
        [int]$SlackSec = 5
    )
    $proc = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
    if (-not $proc) { return 'unknown' }
    try { $started = $proc.StartTime } catch { return 'unknown' }
    $written = (Get-Item -LiteralPath $PidFilePath -Force -ErrorAction SilentlyContinue).LastWriteTime
    if (-not $written) { return 'unknown' }
    if ($started -gt $written.AddSeconds($SlackSec)) { return 'reused' }
    return 'match'
}

Export-ModuleMember -Function New-FreshLog, Remove-OldRotatedLogs, Resolve-RunDir, Resolve-StopRunDirs, Stop-ProcessTreeByLiveness, Test-PidFileOwnsProcess

#requires -Version 5.1
# vite 8.4.0 writes node_modules\.vite\lock\<hash>.json for every `vite` /
# `vite build` / `vite preview` run and refuses to start when a lock's PID
# still looks alive (process.kill(pid, 0) answering EPERM, as a recycled
# service PID does on Windows, counts as alive) and its start time cannot be
# read: "Found another Vite dev process ... Pass --bypass-lock". stop-app's
# `taskkill /T /F` skips Vite's exit handler, so the file outlives the process.
#
# start-app.ps1 already decides whether :5173 has a listener before spawning
# the frontend. Once it has decided the port is free no Vite dev server of
# this checkout can be running, so any lock file left behind is stale and
# safe to delete. When the port is busy the lock belongs to the live server
# and is left alone.
#
# Extracted into its own module (mirrors log-utils.psm1) so Pester can
# exercise it without running the full start sequence.
function Clear-StaleViteLock {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]
        [string]$RepoRoot,

        # $true when the frontend port has a listener: leave the lock alone.
        [Parameter(Mandatory)]
        [bool]$PortInUse
    )
    if ($PortInUse) { return 0 }
    $lockDir = Join-Path $RepoRoot "node_modules\.vite\lock"
    if (-not (Test-Path -LiteralPath $lockDir -PathType Container)) { return 0 }
    $removed = 0
    foreach ($f in @(Get-ChildItem -LiteralPath $lockDir -Force -ErrorAction SilentlyContinue)) {
        try {
            Remove-Item -LiteralPath $f.FullName -Recurse -Force -ErrorAction Stop
            $removed++
        } catch {}
    }
    return $removed
}

Export-ModuleMember -Function Clear-StaleViteLock

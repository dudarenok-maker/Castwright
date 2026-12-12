#requires -Version 5.1
# #2632 N27/N29 — the sidecar port stop-app.ps1's belt-and-braces listener
# sweep targets is per-checkout since #2632 (LOCAL_TTS_PORT), not always the
# factory default :9000. A hardcoded 9000 in the sweep list force-kills
# whatever is listening there from a worktree whose own sidecar lives on a
# different port — typically the PRIMARY checkout's sidecar, mid-generation.
#
# The Node server already records the port it actually owns in a port-keyed
# .run\tts.owner.<port>.json (SidecarOwnerNote, server/src/tts/sidecar-owner.ts)
# the moment it claims ownership, so read THAT first — glob the run dir for
# tts.owner.*.json and trust it only when exactly one such file exists (two or
# more means this run dir is shared across ports, #2641, and neither can be
# trusted over the other; zero means no sidecar has claimed a note here). But
# the note is absent in three routine states (N29): after a clean shutdown
# (releaseSidecarOwnership unlinks it), with autoStartSidecar off (the note is
# never written), or when this checkout's own server\.env sets LOCAL_TTS_PORT
# but no sidecar has claimed it yet. Falling back to the factory default 9000
# there is the one dangerous value — it is guaranteed to belong to a DIFFERENT
# checkout in exactly those states, and this script force-kills whatever
# answers on it.
# So the fallback instead reads LOCAL_TTS_PORT out of THIS checkout's own
# server\.env (server/src/load-env.ts's source, and the same file
# wt-new.mjs:166 writes per-worktree) — the port this checkout is actually
# configured for. Only when neither source yields a port does this return
# $null, meaning "don't sweep the TTS port at all" — never blind-kill 9000.
#
# Extracted into its own module (mirrors log-utils.psm1) so Pester can
# exercise the resolution logic without running the full stop sequence
# (which taskkills real processes).
# Single validity rule for a LOCAL_TTS_PORT spelling, shared with the
# server's own resolveSidecarPort() (server/src/tts/sidecar-owner.ts,
# hardened at #2632 N28): a plain decimal-integer spelling only, 1-65535.
# [int]::TryParse alone accepts a leading "+" ("+9010") that the server's
# `/^\d+$/` gate rejects — this must reject exactly what the server rejects
# (#2632 N36), or the sweep can target a port the server never bound to.
function Get-LocalTtsPortValue {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]
        [AllowEmptyString()]
        [string] $Raw
    )
    if ($Raw -notmatch '^\d+$') { return $null }
    $port = 0
    if ([int]::TryParse($Raw, [ref]$port) -and $port -gt 0 -and $port -lt 65536) {
        return $port
    }
    return $null
}

# The port spelling the SERVER's PORT / LAN_HTTPS_PORT and Vite's VITE_PORT
# accept: all three go through a bare `Number(...)`, which takes a leading "+"
# ("+8140" -> 8140, measured against the real consumers) where
# Get-LocalTtsPortValue (LOCAL_TTS_PORT's `/^\d+$/` gate) does not. Plain
# decimal digits with an optional "+", 1-65535; anything else -> $null.
# (Number() also takes "8140.0", hex and exponent spellings; nobody writes a
# port that way, so those fall back to the default rather than being mirrored.)
function Get-NumberPortValue {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]
        [AllowEmptyString()]
        [string] $Raw
    )
    if ($Raw -notmatch '^\+?\d+$') { return $null }
    $port = 0
    if ([int]::TryParse($Raw.TrimStart('+'), [ref]$port) -and $port -gt 0 -and $port -lt 65536) {
        return $port
    }
    return $null
}

# The value of one `KEY=value` assignment (the text after the "="), the way
# process.loadEnvFile reads it: an opening quote (" ' or `) takes everything up
# to its matching close and ignores the rest of the line, an unquoted value
# stops at the first "#" and is trimmed. (Measured against the real function:
# `PORT=8140 # x` and `PORT=8140#x` both give "8140", `PORT='8140' # c` too.)
function ConvertFrom-EnvAssignmentValue {
    [CmdletBinding()]
    param(
        [AllowEmptyString()]
        [string] $Text
    )
    $v = $Text.TrimStart(" `t")
    if ($v.Length -gt 0) {
        $q = $v[0]
        if ($q -eq '"' -or $q -eq "'" -or $q -eq '`') {
            $close = $v.IndexOf($q, 1)
            if ($close -ge 0) { return $v.Substring(1, $close - 1) }
        }
    }
    $hashIndex = $v.IndexOf('#')
    if ($hashIndex -ge 0) { $v = $v.Substring(0, $hashIndex) }
    return $v.Trim()
}

# The env files Vite's loadEnv(mode, dir, '') reads for `vite` (mode
# "development"), in the order it applies them: a later file beats an earlier
# one. process.env beats all of them (Get-ConfiguredPortFromEnv checks it first).
function Get-ViteEnvFiles {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]
        [string] $Dir,
        [string] $Mode = 'development'
    )
    return @(
        (Join-Path $Dir '.env'),
        (Join-Path $Dir '.env.local'),
        (Join-Path $Dir ".env.$Mode"),
        (Join-Path $Dir ".env.$Mode.local")
    )
}

# THE reader for every env-sourced port both launchers need: stop-app.ps1's
# sweep (LOCAL_TTS_PORT, PORT and VITE_PORT, #2632 N39) and start-app.ps1's
# readiness gate (Resolve-AppPorts, #5785). One reader so the two can never
# disagree about which ports a checkout owns.
#
# It mirrors process.loadEnvFile (server\.env) and, for the Vite keys, Vite's
# loadEnv, whose results agree on every shape below (both recorded from the
# real functions; pinned in sidecar-sweep-port.Tests.ps1).
# -EnvPath may list several files, earliest first (Vite's chain); the last
# assignment across all of them wins. -Rule picks the per-key validity rule:
# 'Digits' (default; LOCAL_TTS_PORT) or 'Number' (PORT, LAN_HTTPS_PORT,
# VITE_PORT; a leading "+" is valid). A key that resolves to nothing valid
# returns $null; the caller applies any default.
#
# Things this MUST match, measured directly against the real functions:
# - #2632 N36: a shell-exported value wins over the file -- loadEnvFile
#   never overwrites an already-present process.env entry, and Vite's loadEnv
#   lets process.env win too. -Environment (default: the process environment)
#   is what "present" means.
# - #2632 N42: on a DUPLICATE key the LAST assignment wins, even when that
#   last line carries an inline comment.
# - #2632 N52 -- BOM: `Get-Content` SILENTLY STRIPS a leading UTF-8 BOM;
#   process.loadEnvFile (and Vite) do NOT, so a BOM-prefixed first line's key
#   is literally "<BOM>PORT" and never matches "PORT". Raw bytes are decoded by
#   hand so the BOM survives and blocks the match here too (.NET regex `\s`
#   does NOT match U+FEFF, unlike JS regex `\s`).
# - #2632 N52 -- inline comments, plus (#5785) quoted values, an `export `
#   prefix and CRLF line ends: see ConvertFrom-EnvAssignmentValue.
# NOT mirrored (a launcher that writes these shapes is out of scope; wt-new.mjs
# and every template write plain KEY=value lines): a quoted value that spans
# several lines (a later `PORT=` inside it would be read as an assignment here),
# spaces inside the quotes (`PORT=" 8140 "` reads as unset here, 8140 there), and
# `${VAR}` expansion (Vite's loadEnv expands it, the reader does not).
function Get-ConfiguredPortFromEnv {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]
        [string] $Key,
        [string[]] $EnvPath,
        [ValidateSet('Digits', 'Number')]
        [string] $Rule = 'Digits',
        [hashtable] $Environment,
        [switch] $CaseSensitiveKey
    )
    $validate = if ($Rule -eq 'Number') { { param($r) Get-NumberPortValue -Raw $r } } else { { param($r) Get-LocalTtsPortValue -Raw $r } }
    $envValue = if ($PSBoundParameters.ContainsKey('Environment')) {
        if ($Environment.ContainsKey($Key)) { "$($Environment[$Key])" } else { $null }
    } else {
        [Environment]::GetEnvironmentVariable($Key)
    }
    if ($envValue) {
        return (& $validate $envValue)
    }
    # -cmatch throughout: Node treats only a lowercase `export ` as the prefix, so
    # `EXPORT PORT=` is not an assignment. A KEY is case-insensitive only for
    # server\.env (process.env is case-insensitive on Windows, #2632 N48); Vite's
    # env object is a plain case-sensitive map, so `vite_port=` is not VITE_PORT
    # there -- the Vite chain passes -CaseSensitiveKey.
    $keyPattern = [regex]::Escape($Key)
    if (-not $CaseSensitiveKey) { $keyPattern = '(?i:' + $keyPattern + ')' }
    $assignment = '^[ \t]*(?:export[ \t]+)?' + $keyPattern + '[ \t]*=(.*)$'
    $found = $null
    foreach ($path in @($EnvPath)) {
        if (-not $path -or -not (Test-Path -LiteralPath $path -PathType Leaf)) { continue }
        try {
            # Raw bytes decoded by hand (never Get-Content) so a leading BOM
            # survives into $raw exactly as process.loadEnvFile sees it.
            $bytes = [System.IO.File]::ReadAllBytes($path)
            $raw = [System.Text.Encoding]::UTF8.GetString($bytes)
        } catch {
            continue
        }
        foreach ($line in ($raw -split "`r`n|`n|`r")) {
            if ($line -cmatch $assignment) {
                $found = ConvertFrom-EnvAssignmentValue -Text $Matches[1]
            }
        }
    }
    if ($null -eq $found) { return $null }
    return (& $validate $found)
}

function Get-LocalTtsPortFromServerEnv {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]
        [string] $ServerEnvPath
    )
    return Get-ConfiguredPortFromEnv -Key 'LOCAL_TTS_PORT' -EnvPath $ServerEnvPath
}

# Resolve this checkout's own configured PORT (server\.env) — the same
# per-checkout, never-guess-the-primary's-value discipline as the TTS port,
# extended to the class of hardcoded base ports (#2632 N39): a worktree's
# server\.env always carries an explicit PORT (wt-new.mjs writes one per
# slot), so this resolves for every worktree; a hand-edited primary checkout
# with no PORT line returns $null, meaning "don't sweep the server port"
# rather than guessing :8080 — the same trade Get-SidecarSweepPort already
# makes for LOCAL_TTS_PORT.
function Get-ConfiguredServerPort {
    [CmdletBinding()]
    param(
        [string] $ServerEnvPath
    )
    return Get-ConfiguredPortFromEnv -Key 'PORT' -EnvPath $ServerEnvPath -Rule Number
}

# Resolve this checkout's own configured VITE_PORT — the Vite-side sibling of
# Get-ConfiguredServerPort (#2632 N39). -EnvLocalPath takes one file or Vite's
# whole chain (Get-ViteEnvFiles, earliest first). Same reader as the server
# port, with the "Number" rule vite.config.ts applies (`Number(env.VITE_PORT)`).
function Get-ConfiguredVitePort {
    [CmdletBinding()]
    param(
        [string[]] $EnvLocalPath
    )
    return Get-ConfiguredPortFromEnv -Key 'VITE_PORT' -EnvPath $EnvLocalPath -Rule Number -CaseSensitiveKey
}

function Get-SidecarSweepPort {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]
        [string] $RunDir,
        [string] $ServerEnvPath
    )
    $noteFiles = @(Get-ChildItem -Path $RunDir -Filter 'tts.owner.*.json' -File -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -cmatch '^tts\.owner\.[0-9]+\.json$' })

    # Exactly one note file: read and use it (if valid).
    if ($noteFiles.Count -eq 1) {
        try {
            $note = Get-Content $noteFiles[0].FullName -Raw -ErrorAction Stop | ConvertFrom-Json
            # Windows PowerShell 5.1's ConvertFrom-Json deserialises every JSON
            # number as [double] (pwsh7 may give [long]/[int]) — [int]$note.port
            # on a [double] ROUNDS rather than rejects, so a fractional port
            # (e.g. a corrupt "9000.5") would silently resolve to 9000, the one
            # value this resolver must never guess. Mirror .mjs's
            # Number.isInteger() semantics: a [double] is only accepted when it
            # has no fractional component.
            $isWholeNumber = ($note.port -is [int]) -or ($note.port -is [long]) -or
                (($note.port -is [double]) -and ($note.port -eq [math]::Truncate($note.port)))
            if ($isWholeNumber) {
                $port = [int]$note.port
                if ($port -gt 0 -and $port -lt 65536) { return $port }
            }
        } catch {
            # Unreadable or corrupt — fall through to server\.env fallback.
        }
    }
    # Zero notes, more than one note, or corrupt: ambiguous or absent — fall back to server\.env.
    if ($ServerEnvPath) { return Get-LocalTtsPortFromServerEnv -ServerEnvPath $ServerEnvPath }
    return $null
}

# Build the full list of ports stop-app.ps1 should sweep: the base ports
# (frontend/server/LAN-HTTPS) plus the resolved sidecar port, when one
# resolves. This is the ENTIRE call-site computation, not just the
# port-resolution step — pulled out so the exact list stop-app.ps1 sweeps is
# itself Pester-testable, rather than only Get-SidecarSweepPort in isolation.
# #2632 N34: a call site that stops USING the resolved port (while still
# calling the resolver) must redden a test — that requires testing the
# assembled list, not the resolver alone.
function Get-PortsToSweep {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]
        [AllowEmptyCollection()]
        [int[]] $BasePorts,
        [Parameter(Mandatory)]
        [string] $RunDir,
        [string] $ServerEnvPath
    )
    $ttsPort = Get-SidecarSweepPort -RunDir $RunDir -ServerEnvPath $ServerEnvPath
    if ($ttsPort) { return @($BasePorts) + @($ttsPort) }
    return @($BasePorts)
}

# #2632 N53 — decide the final stop-summary line (or none), so stop-app.ps1
# stops unconditionally claiming "[OK] nothing to stop". Three distinct
# outcomes were being collapsed into one message:
# - a PID kill actually happened (KilledAny) — the per-item [STOP] lines
#   already said so, no summary needed;
# - the sweep found something it could not clear (SweepIncomplete: a
#   Stop-Process kill was denied) — claiming "nothing to stop" here is
#   false reassurance, and the [SWEEP] line above already reported it;
# - zero ports resolved for this checkout at all (Ports is empty) — this
#   means "nothing was CHECKED", not "checked and found clear", and must
#   read differently from the confirmed-clear case.
# Pulled out (mirrors Get-PortsToSweep) so this decision is itself
# unit-testable without spinning up real listeners/PIDs.
function Get-StopSummaryMessage {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)] [bool] $KilledAny,
        [Parameter(Mandatory)] [bool] $SweepIncomplete,
        [Parameter(Mandatory)] [AllowEmptyCollection()] [int[]] $Ports
    )
    if ($KilledAny) { return $null }
    if ($SweepIncomplete) { return $null }
    if ($Ports.Count -eq 0) { return "[OK] nothing to stop (no ports resolved for this checkout)" }
    return "[OK] nothing to stop"
}

# #5785 -- the ports `npm start` (start-app.ps1) must wait on. The server binds
# PORT (or LAN_HTTPS_PORT when LAN_HTTPS=1) from server\.env and Vite binds
# VITE_PORT from its env-file chain (.env, .env.local, .env.development,
# .env.development.local, later wins -- Get-ViteEnvFiles, read from -ViteEnvDir),
# a real environment variable beating every file; a port-slot worktree from
# scripts/wt-new.mjs sets them away from 8080 / 5173. Every value comes through
# Get-ConfiguredPortFromEnv (the reader stop-app.ps1's sweep uses too), then the
# server's own defaults apply to a missing file / key or an invalid value:
# 8080 / 8443 / 5173 (server/src/index.ts, vite.config.ts).
#
# ApiProxy is the port Vite's /api proxy targets, resolved exactly as
# vite.config.ts does: Number(env.VITE_API_PORT ?? env.PORT ?? (useHttps ?
# 8443 : 8080)), `env` being Vite's loadEnv over the ROOT env-file chain plus the
# process environment. It never reads server\.env and never reads LAN_HTTPS_PORT,
# so it can differ from Server (PORT only in server\.env, or a custom
# LAN_HTTPS_PORT); the caller must refuse to report READY then.
function Resolve-AppPorts {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$ServerEnvPath,
        [Parameter(Mandatory)][string]$ViteEnvDir,
        [bool]$LanHttps = $false,
        [hashtable]$Environment
    )
    if (-not $PSBoundParameters.ContainsKey('Environment')) {
        $Environment = @{}
        foreach ($k in 'PORT', 'LAN_HTTPS_PORT', 'VITE_PORT', 'VITE_API_PORT') {
            $v = [Environment]::GetEnvironmentVariable($k)
            if ($v) { $Environment[$k] = $v }
        }
    }
    $serverKey = if ($LanHttps) { 'LAN_HTTPS_PORT' } else { 'PORT' }
    $server = Get-ConfiguredPortFromEnv -Key $serverKey -EnvPath $ServerEnvPath -Rule Number -Environment $Environment
    $frontend = Get-ConfiguredPortFromEnv -Key 'VITE_PORT' -EnvPath (Get-ViteEnvFiles -Dir $ViteEnvDir) -Rule Number -Environment $Environment -CaseSensitiveKey
    $viteChain = Get-ViteEnvFiles -Dir $ViteEnvDir
    $apiProxy = Get-ConfiguredPortFromEnv -Key 'VITE_API_PORT' -EnvPath $viteChain -Rule Number -Environment $Environment -CaseSensitiveKey
    if (-not $apiProxy) { $apiProxy = Get-ConfiguredPortFromEnv -Key 'PORT' -EnvPath $viteChain -Rule Number -Environment $Environment -CaseSensitiveKey }
    if (-not $apiProxy) { $apiProxy = if ($LanHttps) { 8443 } else { 8080 } }
    if (-not $server) { $server = if ($LanHttps) { 8443 } else { 8080 } }
    if (-not $frontend) { $frontend = 5173 }
    return [pscustomobject]@{ Server = $server; Frontend = $frontend; ApiProxy = $apiProxy }
}

Export-ModuleMember -Function Get-SidecarSweepPort, Get-LocalTtsPortFromServerEnv, Get-PortsToSweep, Get-LocalTtsPortValue, Get-ConfiguredPortFromEnv, Resolve-AppPorts, Get-NumberPortValue, Get-ViteEnvFiles, Get-ConfiguredServerPort, Get-ConfiguredVitePort, Get-StopSummaryMessage

#requires -Version 5.1
# Pester 5.x tests for scripts\lib\sidecar-sweep-port.psm1 (#2632 N27/N29).
# Invoke via scripts\tests\run.ps1 (npm run test:scripts).
#
# N29: the owner note is absent in routine states (clean shutdown,
# autoStartSidecar off, no sidecar claimed yet this run). Falling back to the
# factory default 9000 there is itself the hazard it belongs to a DIFFERENT
# checkout most of the time, so the fallback instead reads LOCAL_TTS_PORT out
# of this checkout's own server\.env, and returns $null (sweep nothing) only
# when neither source yields a port.

BeforeAll {
    $modulePath = Join-Path $PSScriptRoot "..\lib\sidecar-sweep-port.psm1"
    Import-Module $modulePath -Force

    # Parent pid for note fixtures. Process.Parent exists only in pwsh 7 (it is
    # $null under Windows PowerShell 5.1, which wrote `"ppid":,` and got the
    # note rejected), so use CIM where it exists and fall back to .Parent
    # where it does not (pwsh on POSIX).
    function Get-ParentPid {
        if (Get-Command Get-CimInstance -ErrorAction SilentlyContinue) {
            return (Get-CimInstance Win32_Process -Filter "ProcessId=$PID").ParentProcessId
        }
        return (Get-Process -Id $PID).Parent.Id
    }

    # #2632 N52 — `Set-Content -Encoding utf8` WRITES a UTF-8 BOM under
    # Windows PowerShell 5.1 (measured: `ef bb bf 4c` — the file's own
    # fixtures were quietly exercising the BOM-prefixed cell on every run
    # under 5.1, never the plain one, and could never surface a BOM/no-BOM
    # divergence either way). Write exact bytes instead so a test controls
    # precisely what it means to test. No-BOM is the default for every
    # existing "plain env content" fixture; Set-EnvFixtureWithBom exists
    # only for the dedicated BOM cell below. Defined here (inside BeforeAll,
    # like the module import above) rather than at script scope: Pester 5
    # runs discovery and Run in separate passes, and a plain top-level
    # `function` from discovery is not guaranteed visible to It blocks in Run.
    function Set-EnvFixture {
        [CmdletBinding()]
        param(
            [Parameter(Mandatory)] [string] $Path,
            [Parameter(Mandatory)] [string] $Content
        )
        [System.IO.File]::WriteAllBytes($Path, [System.Text.Encoding]::UTF8.GetBytes($Content))
    }

    function Set-EnvFixtureWithBom {
        [CmdletBinding()]
        param(
            [Parameter(Mandatory)] [string] $Path,
            [Parameter(Mandatory)] [string] $Content
        )
        $bom = [byte[]](0xEF, 0xBB, 0xBF)
        $bytes = $bom + [System.Text.Encoding]::UTF8.GetBytes($Content)
        [System.IO.File]::WriteAllBytes($Path, $bytes)
    }
}

Describe 'Get-SidecarSweepPort' {
    BeforeEach {
        $script:tempDir = Join-Path ([System.IO.Path]::GetTempPath()) "sweep-port-$([Guid]::NewGuid())"
        New-Item -ItemType Directory -Path $script:tempDir | Out-Null
        $script:envPath = Join-Path $script:tempDir "server.env"
    }
    AfterEach {
        if (Test-Path $script:tempDir) {
            Remove-Item $script:tempDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    }

    It 'returns the per-checkout port recorded in tts.owner.<port>.json over server\.env (#2632 N27 fix)' {
        $notePath = Join-Path $script:tempDir "tts.owner.9010.json"
        $ppidStr = Get-ParentPid
        Set-Content -Path $notePath -Value "{`"pid`":$PID,`"ppid`":$ppidStr,`"port`":9010,`"startedAt`":`"2026-08-25T00:00:00.000Z`"}" -Encoding utf8
        Set-EnvFixture -Path $script:envPath -Content "LOCAL_TTS_PORT=9020"

        Get-SidecarSweepPort -RunDir $script:tempDir -ServerEnvPath $script:envPath | Should -Be 9010
    }

    It 'falls back to server\.env LOCAL_TTS_PORT when no tts.owner.<port>.json note exists (#2632 N29)' {
        Set-EnvFixture -Path $script:envPath -Content "PORT=8080`nLOCAL_TTS_PORT=9030"

        Get-SidecarSweepPort -RunDir $script:tempDir -ServerEnvPath $script:envPath | Should -Be 9030
    }

    It 'falls back to server\.env LOCAL_TTS_PORT when tts.owner.<port>.json is corrupt JSON' {
        $notePath = Join-Path $script:tempDir "tts.owner.9040.json"
        Set-Content -Path $notePath -Value 'not valid json {{{' -Encoding utf8
        Set-EnvFixture -Path $script:envPath -Content "LOCAL_TTS_PORT=9040"

        Get-SidecarSweepPort -RunDir $script:tempDir -ServerEnvPath $script:envPath | Should -Be 9040
    }

    It 'falls back to server\.env LOCAL_TTS_PORT when the recorded port is out of range' {
        $notePath = Join-Path $script:tempDir "tts.owner.99999.json"
        Set-Content -Path $notePath -Value '{"pid":1234,"ppid":1,"port":99999,"startedAt":"2026-08-25T00:00:00.000Z"}' -Encoding utf8
        Set-EnvFixture -Path $script:envPath -Content "LOCAL_TTS_PORT=9050"

        Get-SidecarSweepPort -RunDir $script:tempDir -ServerEnvPath $script:envPath | Should -Be 9050
    }

    It 'falls back to server\.env LOCAL_TTS_PORT when the recorded port is fractional (narrow review, correctness bug 2)' {
        # [int]$note.port on a [double] ROUNDS rather than rejects -- a corrupt
        # "9000.5" would otherwise silently resolve to 9000, the one value this
        # resolver must never guess (stop-app.ps1 force-kills whatever answers there).
        $notePath = Join-Path $script:tempDir "tts.owner.9010.json"
        Set-Content -Path $notePath -Value '{"pid":1234,"ppid":1,"port":9000.5,"startedAt":"2026-08-25T00:00:00.000Z"}' -Encoding utf8
        Set-EnvFixture -Path $script:envPath -Content "LOCAL_TTS_PORT=9070"

        Get-SidecarSweepPort -RunDir $script:tempDir -ServerEnvPath $script:envPath | Should -Be 9070
    }

    It 'returns $null (sweep nothing) when neither the note nor server\.env yield a port (#2632 N29)' {
        Get-SidecarSweepPort -RunDir $script:tempDir -ServerEnvPath $script:envPath | Should -Be $null
    }

    It 'falls back to server\.env LOCAL_TTS_PORT when two note files exist in the same run dir (#2641 shared-run-dir scenario)' {
        $notePathA = Join-Path $script:tempDir "tts.owner.9010.json"
        $notePathB = Join-Path $script:tempDir "tts.owner.9011.json"
        Set-Content -Path $notePathA -Value '{"pid":1234,"ppid":1,"port":9010,"startedAt":"2026-08-25T00:00:00.000Z"}' -Encoding utf8
        Set-Content -Path $notePathB -Value '{"pid":5678,"ppid":1,"port":9011,"startedAt":"2026-08-25T00:00:01.000Z"}' -Encoding utf8
        Set-EnvFixture -Path $script:envPath -Content "LOCAL_TTS_PORT=9060"

        # Two candidate notes, no way to tell which is current — must not
        # guess between them; fall back exactly as the zero-match case does.
        Get-SidecarSweepPort -RunDir $script:tempDir -ServerEnvPath $script:envPath | Should -Be 9060
    }

    It 'falls back to server\.env LOCAL_TTS_PORT when the only tts.owner.*.json file has a non-numeric port segment (#2641 digits-only fix)' {
        $notePath = Join-Path $script:tempDir "tts.owner.stale.json"
        Set-Content -Path $notePath -Value '{"pid":1234,"ppid":1,"port":9075,"startedAt":"2026-08-25T00:00:00.000Z"}' -Encoding utf8
        Set-EnvFixture -Path $script:envPath -Content "LOCAL_TTS_PORT=9070"

        # -Filter's '*' wildcard would count this as the sole match and trust
        # its (wrong) port 9075; the port segment must be digits-only,
        # mirroring the .mjs resolver's /^tts\.owner\.\d+\.json$/ exactly, so
        # this must fall back to server\.env's 9070 instead of trusting a
        # malformed filename.
        Get-SidecarSweepPort -RunDir $script:tempDir -ServerEnvPath $script:envPath | Should -Be 9070
    }

    It 'returns $null when server\.env has no LOCAL_TTS_PORT line' {
        Set-EnvFixture -Path $script:envPath -Content "PORT=8080`nWORKSPACE_DIR=..\workspace"

        Get-SidecarSweepPort -RunDir $script:tempDir -ServerEnvPath $script:envPath | Should -Be $null
    }

    It 'never returns the factory-default 9000 as a blind guess (#2632 N29)' {
        # No note, no server\.env at all (ServerEnvPath omitted).
        Get-SidecarSweepPort -RunDir $script:tempDir | Should -Not -Be 9000
    }

    # #2632 N36 — must reject exactly the spellings the server's own
    # resolveSidecarPort() (server/src/tts/sidecar-owner.ts, N28) rejects.
    It 'rejects LOCAL_TTS_PORT spellings the server rejects (<Spelling>)' -TestCases @(
        @{ Spelling = '+9010' }
        @{ Spelling = '1e4' }
        @{ Spelling = '0x2386' }
        @{ Spelling = '9010.0' }
    ) {
        param($Spelling)
        Set-EnvFixture -Path $script:envPath -Content "LOCAL_TTS_PORT=$Spelling"
        Get-SidecarSweepPort -RunDir $script:tempDir -ServerEnvPath $script:envPath | Should -Be $null
    }

    It 'accepts a leading-zero spelling the server also accepts' {
        Set-EnvFixture -Path $script:envPath -Content "LOCAL_TTS_PORT=007"
        Get-SidecarSweepPort -RunDir $script:tempDir -ServerEnvPath $script:envPath | Should -Be 7
    }

    It 'prefers a shell-set LOCAL_TTS_PORT over server\.env, mirroring process.loadEnvFile precedence' {
        Set-EnvFixture -Path $script:envPath -Content "LOCAL_TTS_PORT=9010"
        $prev = $env:LOCAL_TTS_PORT
        $env:LOCAL_TTS_PORT = '9100'
        try {
            Get-SidecarSweepPort -RunDir $script:tempDir -ServerEnvPath $script:envPath | Should -Be 9100
        } finally {
            if ($null -eq $prev) { Remove-Item Env:\LOCAL_TTS_PORT -ErrorAction SilentlyContinue }
            else { $env:LOCAL_TTS_PORT = $prev }
        }
    }

    # #2632 N42 — process.loadEnvFile takes the LAST assignment of a
    # duplicate key; this reader used to take the FIRST regex match, which
    # could sweep/force-kill a port the server never actually bound to.
    It 'takes the LAST LOCAL_TTS_PORT line on a duplicate key, matching process.loadEnvFile' {
        Set-EnvFixture -Path $script:envPath -Content "LOCAL_TTS_PORT=9010`nLOCAL_TTS_PORT=9020"
        Get-SidecarSweepPort -RunDir $script:tempDir -ServerEnvPath $script:envPath | Should -Be 9020
    }

    # #2632 N52 — a server\.env whose first bytes are a UTF-8 BOM (EF BB BF)
    # decodes to a leading U+FEFF. process.loadEnvFile does NOT strip that
    # BOM before parsing keys, so the BOM-prefixed first line's key is
    # literally "<BOM>LOCAL_TTS_PORT" — the server's own resolveSidecarPort()
    # never sees plain LOCAL_TTS_PORT and falls back to 9000. Measured
    # directly against process.loadEnvFile (not assumed): with this exact
    # byte layout, process.env.LOCAL_TTS_PORT stays undefined. This reader
    # must resolve $null here too, matching the server, not 9010 — the exact
    # cross-checkout kill hazard this sweep exists to prevent.
    It 'returns $null on a BOM-prefixed LOCAL_TTS_PORT line, matching process.loadEnvFile' {
        Set-EnvFixtureWithBom -Path $script:envPath -Content "LOCAL_TTS_PORT=9010"
        Get-SidecarSweepPort -RunDir $script:tempDir -ServerEnvPath $script:envPath | Should -Be $null
    }

    It 'still resolves LOCAL_TTS_PORT with no BOM present (control for the BOM cell)' {
        Set-EnvFixture -Path $script:envPath -Content "LOCAL_TTS_PORT=9010"
        Get-SidecarSweepPort -RunDir $script:tempDir -ServerEnvPath $script:envPath | Should -Be 9010
    }

    # #2632 N52 — a duplicate key whose LAST occurrence carries a trailing
    # comment. Measured directly against process.loadEnvFile: it strips the
    # inline `# comment` from an unquoted value and takes the LAST
    # assignment, so this content resolves process.env.LOCAL_TTS_PORT to
    # "9011". A reader whose match requires the captured token to run to
    # end-of-line (no trailing comment) fails to match that last line at
    # all and silently falls back to the EARLIER value (9010) the server
    # has already overwritten.
    It 'takes the LAST duplicate value even when it carries a trailing comment, matching process.loadEnvFile' {
        Set-EnvFixture -Path $script:envPath -Content "LOCAL_TTS_PORT=9010`nLOCAL_TTS_PORT=9011 # comment"
        Get-SidecarSweepPort -RunDir $script:tempDir -ServerEnvPath $script:envPath | Should -Be 9011
    }

    # #2754 review finding — the regex must be case-sensitive and use ASCII
    # digits only, matching the .mjs twin exactly. PowerShell's -match is
    # case-insensitive by default and .NET \d is Unicode-digit-aware, so
    # the regex must use -cmatch and [0-9] to align with JS /^tts\.owner\.\d+\.json$/.
    It 'rejects uppercase tts.owner.*.json filename (case-sensitive matching only)' {
        # Create a single uppercase file: -match would accept it (case-insensitive),
        # but -cmatch should reject it and fall back to server\.env
        $notePathUpper = Join-Path $script:tempDir "TTS.OWNER.9000.JSON"
        Set-Content -Path $notePathUpper -Value '{"pid":1234,"ppid":1,"port":9000,"startedAt":"2026-08-25T00:00:00.000Z"}' -Encoding utf8
        Set-EnvFixture -Path $script:envPath -Content "LOCAL_TTS_PORT=9070"

        # Uppercase file should NOT be trusted; fall back to server\.env with -cmatch
        Get-SidecarSweepPort -RunDir $script:tempDir -ServerEnvPath $script:envPath | Should -Be 9070
    }

    It 'rejects mixed-case tts.owner.*.json filename (case-sensitive matching only)' {
        # Create a single mixed-case file
        $notePathMixed = Join-Path $script:tempDir "Tts.Owner.9010.Json"
        Set-Content -Path $notePathMixed -Value '{"pid":5678,"ppid":1,"port":9010,"startedAt":"2026-08-25T00:00:00.000Z"}' -Encoding utf8
        Set-EnvFixture -Path $script:envPath -Content "LOCAL_TTS_PORT=9070"

        # Mixed-case file should NOT be trusted; fall back to server\.env with -cmatch
        Get-SidecarSweepPort -RunDir $script:tempDir -ServerEnvPath $script:envPath | Should -Be 9070
    }

    It 'matches lowercase tts.owner.*.json (control for the case-sensitivity cell)' {
        $notePath = Join-Path $script:tempDir "tts.owner.9010.json"
        $ppidStr = Get-ParentPid
        Set-Content -Path $notePath -Value "{`"pid`":$PID,`"ppid`":$ppidStr,`"port`":9010,`"startedAt`":`"2026-08-25T00:00:00.000Z`"}" -Encoding utf8
        Set-EnvFixture -Path $script:envPath -Content "LOCAL_TTS_PORT=9070"

        # Lowercase tts.owner.9010.json should be matched and trusted
        Get-SidecarSweepPort -RunDir $script:tempDir -ServerEnvPath $script:envPath | Should -Be 9010
    }

    It '#2754 -- uses a stale note (dead PID) when it is the only one (orphan detection)' {
        # Concrete scenario: a server crashed hard (taskkill /T /F), leaving its sidecar
        # running and orphaned. The note has a dead PID, but its EXISTENCE is the signal
        # for the sweep to know "reap this port". If the resolver filters by PID liveness
        # on the read side, it loses the signal for orphan detection.

        $staleNotePath = Join-Path $script:tempDir "tts.owner.9010.json"

        # Stale note: dead PID (99999 is virtually guaranteed never to be running)
        Set-Content -Path $staleNotePath -Value '{"pid":99999,"ppid":1,"port":9010,"startedAt":"2026-08-25T00:00:00.000Z"}' -Encoding utf8

        Set-EnvFixture -Path $script:envPath -Content "LOCAL_TTS_PORT=9020"

        # The single note should be used (9010), not fall back to server\.env (9020),
        # even though its PID is dead. This is critical for `npm run stop` to detect
        # and reap an orphaned sidecar left by a hard-killed server.
        Get-SidecarSweepPort -RunDir $script:tempDir -ServerEnvPath $script:envPath | Should -Be 9010
    }

    It '#2754 -- falls back to server\.env when multiple notes exist' {
        $notePathA = Join-Path $script:tempDir "tts.owner.9010.json"
        $notePathB = Join-Path $script:tempDir "tts.owner.9011.json"

        # Two notes — ambiguous case, cannot distinguish which is the actual sidecar.
        Set-Content -Path $notePathA -Value '{"pid":99999,"ppid":1,"port":9010,"startedAt":"2026-08-25T00:00:00.000Z"}' -Encoding utf8
        Set-Content -Path $notePathB -Value '{"pid":99998,"ppid":1,"port":9011,"startedAt":"2026-08-25T00:00:01.000Z"}' -Encoding utf8

        Set-EnvFixture -Path $script:envPath -Content "LOCAL_TTS_PORT=9030"

        # Multiple notes = ambiguous — fall back to server\.env.
        Get-SidecarSweepPort -RunDir $script:tempDir -ServerEnvPath $script:envPath | Should -Be 9030
    }

    It '#2754 -- handles ambiguity defensively (multiple notes)' {
        # Edge case: two notes present — the resolver cannot distinguish which one
        # represents the actual sidecar, so it treats this as ambiguous and falls back.

        $notePath1 = Join-Path $script:tempDir "tts.owner.9010.json"
        $notePath2 = Join-Path $script:tempDir "tts.owner.9011.json"
        $pidStr = $PID
        $ppidStr = Get-ParentPid

        # Two notes (we use current process for testing, but they could be dead or live)
        Set-Content -Path $notePath1 -Value "{`"pid`":$pidStr,`"ppid`":1,`"port`":9010,`"startedAt`":`"2026-08-25T00:00:00.000Z`"}" -Encoding utf8
        Set-Content -Path $notePath2 -Value "{`"pid`":$pidStr,`"ppid`":1,`"port`":9011,`"startedAt`":`"2026-08-25T00:00:01.000Z`"}" -Encoding utf8

        Set-EnvFixture -Path $script:envPath -Content "LOCAL_TTS_PORT=9040"

        # Multiple notes = ambiguous — fall back to server\.env.
        Get-SidecarSweepPort -RunDir $script:tempDir -ServerEnvPath $script:envPath | Should -Be 9040
    }
}

# #2632 N53 — stop-app.ps1 used to print "[OK] nothing to stop"
# unconditionally whenever no PID kill happened, even after a
# Stop-Process sweep-kill was denied, or when zero ports even resolved for
# this checkout (so nothing was actually checked). Both are false
# reassurance distinct from "checked known ports and found them clear".
Describe 'Get-StopSummaryMessage (#2632 N53)' {
    It 'returns $null when a PID kill happened (per-item lines already said so)' {
        Get-StopSummaryMessage -KilledAny $true -SweepIncomplete $false -Ports @(8080) | Should -Be $null
    }

    It 'returns $null when the sweep is incomplete (a Stop-Process kill was denied)' {
        Get-StopSummaryMessage -KilledAny $false -SweepIncomplete $true -Ports @(8080) | Should -Be $null
    }

    It 'distinguishes "no ports resolved" from "checked and clear"' {
        Get-StopSummaryMessage -KilledAny $false -SweepIncomplete $false -Ports @() |
            Should -Be "[OK] nothing to stop (no ports resolved for this checkout)"
        Get-StopSummaryMessage -KilledAny $false -SweepIncomplete $false -Ports @(8080) |
            Should -Be "[OK] nothing to stop"
    }
}

Describe 'Get-ConfiguredServerPort / Get-ConfiguredVitePort (#2632 N39)' {
    BeforeEach {
        $script:tempDir = Join-Path ([System.IO.Path]::GetTempPath()) "sweep-port-$([Guid]::NewGuid())"
        New-Item -ItemType Directory -Path $script:tempDir | Out-Null
        $script:envPath = Join-Path $script:tempDir "server.env"
    }
    AfterEach {
        if (Test-Path $script:tempDir) {
            Remove-Item $script:tempDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    }

    It 'reads this checkout''s own PORT from server\.env' {
        Set-EnvFixture -Path $script:envPath -Content "PORT=8200`nWORKSPACE_DIR=..\workspace"
        Get-ConfiguredServerPort -ServerEnvPath $script:envPath | Should -Be 8200
    }

    It 'takes the LAST PORT line on a duplicate key' {
        Set-EnvFixture -Path $script:envPath -Content "PORT=8080`nPORT=8200"
        Get-ConfiguredServerPort -ServerEnvPath $script:envPath | Should -Be 8200
    }

    It 'returns $null (sweep nothing) when server\.env has no PORT line' {
        Set-EnvFixture -Path $script:envPath -Content "WORKSPACE_DIR=..\workspace"
        Get-ConfiguredServerPort -ServerEnvPath $script:envPath | Should -Be $null
    }

    It 'prefers a shell-set PORT over server\.env' {
        Set-EnvFixture -Path $script:envPath -Content "PORT=8200"
        $prev = $env:PORT
        $env:PORT = '8300'
        try {
            Get-ConfiguredServerPort -ServerEnvPath $script:envPath | Should -Be 8300
        } finally {
            if ($null -eq $prev) { Remove-Item Env:\PORT -ErrorAction SilentlyContinue }
            else { $env:PORT = $prev }
        }
    }

    It 'reads this checkout''s own VITE_PORT from .env.local' {
        Set-EnvFixture -Path $script:envPath -Content "VITE_PORT=5293`nPORT=8200"
        Get-ConfiguredVitePort -EnvLocalPath $script:envPath | Should -Be 5293
    }

    It 'returns $null (sweep nothing) when .env.local has no VITE_PORT line' {
        Set-EnvFixture -Path $script:envPath -Content "PORT=8200"
        Get-ConfiguredVitePort -EnvLocalPath $script:envPath | Should -Be $null
    }

    # #2632 N39 — stop-app.ps1 used to hardcode @(5173, 8080, 8443) as its
    # base sweep list, which is the PRIMARY checkout's ports regardless of
    # what THIS checkout is configured for. Behavioural: drives a
    # worktree-shaped server\.env through the real resolver the same way
    # stop-app.ps1's call site does, so a reversion has nowhere to hide.
    It 'resolves a worktree-shaped server\.env to its OWN port, not the primary''s 8080' {
        Set-EnvFixture -Path $script:envPath -Content "PORT=8090`nWORKSPACE_DIR=..\castwright-workspace`nLOCAL_TTS_PORT=9010"
        $resolved = Get-ConfiguredServerPort -ServerEnvPath $script:envPath
        $resolved | Should -Be 8090
        $resolved | Should -Not -Be 8080
    }
}

Describe 'Get-PortsToSweep (#2632 N34)' {
    BeforeEach {
        $script:tempDir = Join-Path ([System.IO.Path]::GetTempPath()) "sweep-port-$([Guid]::NewGuid())"
        New-Item -ItemType Directory -Path $script:tempDir | Out-Null
        $script:envPath = Join-Path $script:tempDir "server.env"
    }
    AfterEach {
        if (Test-Path $script:tempDir) {
            Remove-Item $script:tempDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    }

    # Behavioural, not source-text: this is the ENTIRE call-site computation
    # stop-app.ps1 uses, so mutating the call site to discard the resolved
    # port (pass 7's mutant G: `$ports = @(5173, 8080, 8443, 9000)`, resolver
    # still called) has nowhere to hide — there's no logic left at the call
    # site to independently mutate away from what's tested here.
    It 'includes the resolved sidecar port from tts.owner.<port>.json' {
        $notePath = Join-Path $script:tempDir "tts.owner.9010.json"
        $ppidStr = Get-ParentPid
        Set-Content -Path $notePath -Value "{`"pid`":$PID,`"ppid`":$ppidStr,`"port`":9010,`"startedAt`":`"2026-08-25T00:00:00.000Z`"}" -Encoding utf8

        $ports = Get-PortsToSweep -BasePorts @(5173, 8080, 8443) -RunDir $script:tempDir -ServerEnvPath $script:envPath
        $ports | Should -Be @(5173, 8080, 8443, 9010)
    }

    It 'includes the resolved sidecar port from server\.env fallback' {
        Set-EnvFixture -Path $script:envPath -Content "LOCAL_TTS_PORT=9030"

        $ports = Get-PortsToSweep -BasePorts @(5173, 8080, 8443) -RunDir $script:tempDir -ServerEnvPath $script:envPath
        $ports | Should -Be @(5173, 8080, 8443, 9030)
    }

    It 'sweeps only the base ports when no sidecar port resolves' {
        $ports = Get-PortsToSweep -BasePorts @(5173, 8080, 8443) -RunDir $script:tempDir -ServerEnvPath $script:envPath
        $ports | Should -Be @(5173, 8080, 8443)
    }

    # #2632 N46 — a checkout with neither .env.local nor a server\.env PORT
    # line (the primary checkout's actual today-state, and the default for
    # anything derived from server/.env.example) resolves $basePorts to an
    # EMPTY array at the stop-app.ps1 call site. [Parameter(Mandatory)] alone
    # on an [int[]] rejects an empty array at bind time — before the function
    # body even runs — so this shape must be exercised directly, not just
    # inferred from the non-empty cases above.
    It 'returns an empty array (never throws) when BasePorts is empty and no sidecar port resolves' {
        $ports = Get-PortsToSweep -BasePorts @() -RunDir $script:tempDir -ServerEnvPath $script:envPath
        $ports | Should -Be @()
    }

    It 'returns just the sidecar port when BasePorts is empty but LOCAL_TTS_PORT=9010 resolves' {
        Set-EnvFixture -Path $script:envPath -Content "LOCAL_TTS_PORT=9010"
        $ports = Get-PortsToSweep -BasePorts @() -RunDir $script:tempDir -ServerEnvPath $script:envPath
        $ports | Should -Be @(9010)
    }
}

Describe 'stop-app.ps1 call site (#2632 N34)' {
    # Narrow structural check on top of Get-PortsToSweep's behavioural
    # coverage: proves stop-app.ps1 actually feeds $ports from
    # Get-PortsToSweep, not a literal array assembled after calling it for
    # its side effects. Deliberately does NOT pin $ttsPort/$serverEnvPath —
    # pinning those identifiers is what reddened on a plain rename in pass 7.
    It '$ports is assigned from Get-PortsToSweep, not a hardcoded array' {
        $source = Get-Content (Join-Path $PSScriptRoot "..\stop-app.ps1") -Raw
        $source | Should -Match '\$ports\s*=\s*@\(\s*Get-PortsToSweep\b'
        $source | Should -Not -Match '\$ports\s*=\s*@\([^)]*9000[^)]*\)'
    }

    # PR #3404 pass 4, yellow C — through the REAL assignment: with no port
    # resolvable, Get-PortsToSweep returns @() which unrolls to $null unless
    # the call site wraps it in @(...), and the Mandatory -Ports binding of
    # Get-StopSummaryMessage then threw instead of printing the OK line. A
    # scratch checkout (no server\.env, no .env.local, empty run dir) is the
    # nothing-to-stop shape; port-bearing env vars are cleared so the host's
    # own config cannot resolve one.
    It 'prints the no-ports-resolved OK message (no binding error) when nothing resolves' {
        $root = Join-Path ([IO.Path]::GetTempPath()) ("stop-app-noports-" + [guid]::NewGuid().ToString('N'))
        $savedEnv = @{}
        try {
            New-Item -ItemType Directory -Path (Join-Path $root 'scripts') -Force | Out-Null
            Copy-Item (Join-Path $PSScriptRoot '..\stop-app.ps1') (Join-Path $root 'scripts')
            Copy-Item (Join-Path $PSScriptRoot '..\lib') (Join-Path $root 'scripts\lib') -Recurse
            $runDir = Join-Path $root 'run'
            New-Item -ItemType Directory -Path $runDir -Force | Out-Null
            foreach ($k in 'PORT', 'VITE_PORT', 'LOCAL_TTS_PORT', 'APP_RUN_DIR') {
                $savedEnv[$k] = [Environment]::GetEnvironmentVariable($k)
                [Environment]::SetEnvironmentVariable($k, $null)
            }
            [Environment]::SetEnvironmentVariable('APP_RUN_DIR', $runDir)
            $shell = (Get-Process -Id $PID).Path
            $out = & $shell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'scripts\stop-app.ps1') 2>&1 | Out-String
            $out | Should -Match 'nothing to stop \(no ports resolved'
            $out | Should -Not -Match 'Cannot bind'
        } finally {
            foreach ($k in $savedEnv.Keys) { [Environment]::SetEnvironmentVariable($k, $savedEnv[$k]) }
            Remove-Item -Recurse -Force $root -ErrorAction SilentlyContinue
        }
    }

    # #3264 — taskkill /T /F never runs the server's own marker release, so
    # stop-app.ps1 prunes the owner markers of dead processes itself (as
    # stop-app.mjs does) and must never delete one whose pid is alive. A real
    # scratch checkout, real exited child for the dead pid, this shell's own
    # pid for the live one.
    It 'prunes a dead server owner marker and keeps one whose pid is alive (#3264)' {
        $root = Join-Path ([IO.Path]::GetTempPath()) ("stop-app-prune-" + [guid]::NewGuid().ToString('N'))
        $savedEnv = @{}
        try {
            New-Item -ItemType Directory -Path (Join-Path $root 'scripts') -Force | Out-Null
            Copy-Item (Join-Path $PSScriptRoot '..\stop-app.ps1') (Join-Path $root 'scripts')
            Copy-Item (Join-Path $PSScriptRoot '..\lib') (Join-Path $root 'scripts\lib') -Recurse
            $runDir = Join-Path $root 'run'
            New-Item -ItemType Directory -Path $runDir -Force | Out-Null
            $shell = (Get-Process -Id $PID).Path
            $dead = Start-Process $shell -ArgumentList @('-NoProfile', '-Command', 'exit 0') -PassThru
            $dead.WaitForExit()
            $deadMarker = Join-Path $runDir 'server.owner.18081.json'
            $liveMarker = Join-Path $runDir 'server.owner.18082.json'
            Set-Content -LiteralPath $deadMarker -Value ('{"pid":' + $dead.Id + ',"port":18081,"https":true,"startedAt":"2026-01-01T00:00:00.000Z"}')
            Set-Content -LiteralPath $liveMarker -Value ('{"pid":' + $PID + ',"port":18082,"https":true,"startedAt":"2026-01-01T00:00:00.000Z"}')
            foreach ($k in 'PORT', 'VITE_PORT', 'LOCAL_TTS_PORT', 'APP_RUN_DIR') {
                $savedEnv[$k] = [Environment]::GetEnvironmentVariable($k)
                [Environment]::SetEnvironmentVariable($k, $null)
            }
            [Environment]::SetEnvironmentVariable('APP_RUN_DIR', $runDir)
            & $shell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'scripts\stop-app.ps1') 2>&1 | Out-Null
            Test-Path -LiteralPath $deadMarker | Should -BeFalse
            Test-Path -LiteralPath $liveMarker | Should -BeTrue
        } finally {
            foreach ($k in $savedEnv.Keys) { [Environment]::SetEnvironmentVariable($k, $savedEnv[$k]) }
            Remove-Item -Recurse -Force $root -ErrorAction SilentlyContinue
        }
    }

    # #2632 N39 — the base-port half of the same hazard: stop-app.ps1 used to
    # pass a literal @(5173, 8080, 8443) as -BasePorts, which is the PRIMARY
    # checkout's ports regardless of what THIS checkout is configured for.
    It 'resolves its base ports via Get-ConfiguredServerPort/Get-ConfiguredVitePort, not a hardcoded 5173/8080' {
        $source = Get-Content (Join-Path $PSScriptRoot "..\stop-app.ps1") -Raw
        $source | Should -Match 'Get-ConfiguredServerPort\b'
        $source | Should -Match 'Get-ConfiguredVitePort\b'
        $source | Should -Not -Match '-BasePorts\s*@\(5173'
    }

    # #2632 N39 pass-8 follow-up — 8443 (LAN HTTPS) is not per-worktree
    # offset by wt-new.mjs, and unlike PORT/VITE_PORT its config alone can't
    # establish ownership of the currently-bound process (dev mode never
    # rebinds, so a losing checkout's LAN server never even starts — "my
    # config says LAN_HTTPS=1" doesn't mean "the thing on :8443 is mine").
    # $basePorts must never gain a literal 8443, in any form.
    It 'never assembles a literal 8443 into $basePorts' {
        $source = Get-Content (Join-Path $PSScriptRoot "..\stop-app.ps1") -Raw
        $source | Should -Not -Match '\$basePorts\s*=\s*@\(8443\)'
        $source | Should -Not -Match '\+\s*@\(8443\)'
        $source | Should -Not -Match '8443\)\s*\+\s*\$basePorts'
    }
}

# #5785 -- start-app.ps1 waited on a hard-coded 8080 / 8443 / 5173, so a
# port-slot worktree (PORT / VITE_PORT moved by scripts/wt-new.mjs) ended
# `[FAIL] Services did not come up` although both services were up. It now
# waits on Resolve-AppPorts, which reads through the SAME reader stop-app.ps1's
# sweep uses (Get-ConfiguredPortFromEnv).
#
# The expected values below were RECORDED from the real consumers, not written
# by hand: Node 24 process.loadEnvFile(server/.env) + the server's
# `Number(process.env.PORT ?? 8080)`, and Vite's own loadEnv('development', dir,
# '') + vite.config.ts's `Number(env.VITE_PORT ?? 5173)`. Raw is what the real
# function put in process.env / env (the cases whose Raw is not a valid port
# -- empty, non-numeric -- are not Node's behaviour: the server would bind a
# random port or throw, and the launcher falls back to the default instead).
# Fixture bytes are written from hex, so a BOM is exactly EF BB BF on Windows
# PowerShell 5.1 and pwsh 7 alike (`Set-Content -Encoding utf8` writes a BOM on
# 5.1 only, which is how the first version of this test passed by accident).
Describe 'Resolve-AppPorts / Get-Configured*Port match the real server and Vite readers (#5785)' {
    BeforeAll {
        function Write-TextFile {
            param([string]$Path, [string]$Text)
            [System.IO.File]::WriteAllText($Path, $Text, (New-Object System.Text.UTF8Encoding($false)))
        }
        function Write-HexFile {
            param([string]$Path, [string]$Hex)
            $bytes = [byte[]]::new($Hex.Length / 2)
            for ($i = 0; $i -lt $bytes.Length; $i++) { $bytes[$i] = [Convert]::ToByte($Hex.Substring($i * 2, 2), 16) }
            [System.IO.File]::WriteAllBytes($Path, $bytes)
        }
    }
    BeforeEach {
        $script:portDir = Join-Path ([System.IO.Path]::GetTempPath()) "appports-$([Guid]::NewGuid())"
        New-Item -ItemType Directory -Path $script:portDir | Out-Null
        $script:serverEnv = Join-Path $script:portDir "server.env"
        $script:savedEnv = @{}
        foreach ($k in 'PORT', 'VITE_PORT', 'VITE_API_PORT', 'VITE_HTTPS', 'LAN_HTTPS_PORT') {
            $script:savedEnv[$k] = [Environment]::GetEnvironmentVariable($k)
            [Environment]::SetEnvironmentVariable($k, $null)
        }
    }
    AfterEach {
        foreach ($k in $script:savedEnv.Keys) { [Environment]::SetEnvironmentVariable($k, $script:savedEnv[$k]) }
        if (Test-Path $script:portDir) {
            Remove-Item $script:portDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    }

    $script:ServerEnvCases = @(
        @{ Name = 'clean'; Hex = '504f52543d383134300a'; Raw = '8140'; Expected = 8140 } # "PORT=8140\n"
        @{ Name = 'inlineComment'; Hex = '504f52543d38313430202320736c6f7420370a'; Raw = '8140'; Expected = 8140 } # "PORT=8140 # slot 7\n"
        @{ Name = 'inlineCommentNoSpace'; Hex = '504f52543d3831343023780a'; Raw = '8140'; Expected = 8140 } # "PORT=8140#x\n"
        @{ Name = 'bomFirstLine'; Hex = 'efbbbf504f52543d383134300a'; Raw = $null; Expected = 8080 } # "<BOM>PORT=8140\n"
        @{ Name = 'bomThenOther'; Hex = 'efbbbf2320630a504f52543d383134300a'; Raw = '8140'; Expected = 8140 } # "<BOM># c\nPORT=8140\n"
        @{ Name = 'quoted'; Hex = '504f52543d2238313430220a'; Raw = '8140'; Expected = 8140 } # "PORT=\"8140\"\n"
        @{ Name = 'quotedComment'; Hex = '504f52543d273831343027202320630a'; Raw = '8140'; Expected = 8140 } # "PORT='8140' # c\n"
        @{ Name = 'exportPrefix'; Hex = '6578706f727420504f52543d383134300a'; Raw = '8140'; Expected = 8140 } # "export PORT=8140\n"
        @{ Name = 'duplicate'; Hex = '504f52543d383134300a504f52543d383135300a'; Raw = '8150'; Expected = 8150 } # "PORT=8140\nPORT=8150\n"
        @{ Name = 'duplicateLastCommented'; Hex = '504f52543d383134300a504f52543d383135302023206e657765720a'; Raw = '8150'; Expected = 8150 } # "PORT=8140\nPORT=8150 # newer\n"
        @{ Name = 'spaces'; Hex = '2020504f5254203d203831343020200a'; Raw = '8140'; Expected = 8140 } # "  PORT = 8140  \n"
        @{ Name = 'plusSign'; Hex = '504f52543d2b383134300a'; Raw = '+8140'; Expected = 8140 } # "PORT=+8140\n"
        @{ Name = 'crlf'; Hex = '504f52543d383134300d0a4f544845523d310d0a'; Raw = '8140'; Expected = 8140 } # "PORT=8140\r\nOTHER=1\r\n"
        @{ Name = 'commentedOnly'; Hex = '2320504f52543d383134300a'; Raw = $null; Expected = 8080 } # "# PORT=8140\n"
        @{ Name = 'empty'; Hex = '504f52543d0a'; Raw = ''; Expected = 8080 } # "PORT=\n"
        @{ Name = 'nonNumeric'; Hex = '504f52543d6162630a'; Raw = 'abc'; Expected = 8080 } # "PORT=abc\n"
        @{ Name = 'lowercaseKey'; Hex = '706f72743d383134300a'; Raw = '8140'; Expected = 8140 } # "port=8140\n"
        @{ Name = 'upperExport'; Hex = '4558504f525420504f52543d383134300a'; Raw = $null; Expected = 8080 } # "EXPORT PORT=8140\n" -- only a lowercase `export ` is a prefix
        @{ Name = 'mixedCaseDup'; Hex = '504f52543d383134300a706f72743d383135300a'; Raw = '8140'; Expected = 8140 } # "PORT=8140\nport=8150\n" -- case-differing spellings: the ASCII-smallest wins (Node 24 loadEnvFile)
        @{ Name = 'mixedCaseDupReversed'; Hex = '706f72743d383135300a504f52543d383134300a'; Raw = '8140'; Expected = 8140 } # "port=8150\nPORT=8140\n" -- order in the file does not matter
        @{ Name = 'mixedCaseDupTitle'; Hex = '506f72743d383136300a706f72743d383135300a'; Raw = '8160'; Expected = 8160 } # "Port=8160\nport=8150\n"
        @{ Name = 'mixedCaseLastOfSpelling'; Hex = '706f72743d383135300a504f52543d383134300a706f72743d383137300a504f52543d383138300a'; Raw = '8180'; Expected = 8180 } # last assignment WITHIN the winning spelling
        @{ Name = 'exportTab'; Hex = '6578706f727409504f52543d383134300a'; Raw = $null; Expected = 8080 } # "export<TAB>PORT=8140" -- `export` needs a space
        @{ Name = 'exportSpaceThenTab'; Hex = '6578706f72742009504f52543d383134300a'; Raw = '8140'; Expected = 8140 } # "export <TAB>PORT=8140"
        @{ Name = 'exportTwoSpaces'; Hex = '6578706f72742020504f52543d383134300a'; Raw = '8140'; Expected = 8140 } # "export  PORT=8140"
        @{ Name = 'loneCr'; Hex = '504f52543d383134300d504f52543d383135300a'; Raw = "8140`rPORT=8150"; Expected = 8080 } # "PORT=8140<CR>PORT=8150" -- a lone CR is not a line end; one invalid value
    )

    $script:ViteEnvCases = @(
        @{ Name = 'clean'; Files = @{ '.env.local' = '564954455f504f52543d353233330a' }; Raw = '5233'; Expected = 5233 } # {".env.local":"VITE_PORT=5233\n"}
        @{ Name = 'lowercaseKey'; Files = @{ '.env.local' = '766974655f706f72743d353233330a' }; Raw = $null; Expected = 5173 } # {".env.local":"vite_port=5233\n"} -- Vite's env object is case-sensitive
        @{ Name = 'mixedCaseKey'; Files = @{ '.env.local' = '566974655f506f72743d353233330a' }; Raw = $null; Expected = 5173 } # {".env.local":"Vite_Port=5233\n"}
        @{ Name = 'inlineComment'; Files = @{ '.env.local' = '564954455f504f52543d35323333202320736c6f7420360a' }; Raw = '5233'; Expected = 5233 } # {".env.local":"VITE_PORT=5233 # slot 6\n"}
        @{ Name = 'bomFirstLine'; Files = @{ '.env.local' = 'efbbbf564954455f504f52543d353233330a' }; Raw = $null; Expected = 5173 } # {".env.local":"<BOM>VITE_PORT=5233\n"}
        @{ Name = 'quoted'; Files = @{ '.env.local' = '564954455f504f52543d2235323333220a' }; Raw = '5233'; Expected = 5233 } # {".env.local":"VITE_PORT=\"5233\"\n"}
        @{ Name = 'duplicateLastCommented'; Files = @{ '.env.local' = '564954455f504f52543d353233330a564954455f504f52543d353234332023206e657765720a' }; Raw = '5243'; Expected = 5243 } # {".env.local":"VITE_PORT=5233\nVITE_PORT=5243 # newer\n"}
        @{ Name = 'envOnly'; Files = @{ '.env' = '564954455f504f52543d353131310a' }; Raw = '5111'; Expected = 5111 } # {".env":"VITE_PORT=5111\n"}
        @{ Name = 'localBeatsEnv'; Files = @{ '.env' = '564954455f504f52543d353131310a'; '.env.local' = '564954455f504f52543d353233330a' }; Raw = '5233'; Expected = 5233 } # {".env":"VITE_PORT=5111\n",".env.local":"VITE_PORT=5233\n"}
        @{ Name = 'developmentBeatsLocal'; Files = @{ '.env.local' = '564954455f504f52543d353233330a'; '.env.development' = '564954455f504f52543d353239300a' }; Raw = '5290'; Expected = 5290 } # {".env.local":"VITE_PORT=5233\n",".env.development":"VITE_PORT=5290\n"}
        @{ Name = 'developmentLocalWins'; Files = @{ '.env' = '564954455f504f52543d353131310a'; '.env.local' = '564954455f504f52543d353233330a'; '.env.development' = '564954455f504f52543d353239300a'; '.env.development.local' = '564954455f504f52543d353330300a' }; Raw = '5300'; Expected = 5300 } # {".env":"VITE_PORT=5111\n",".env.local":"VITE_PORT=5233\n",".env.development":"VITE_PORT=5290\n",".env.development.local":"VITE_PORT=5300\n"}
    )

    It 'server.env <Name>: Resolve-AppPorts waits on the port loadEnvFile gives the server (raw <Raw>)' -ForEach $script:ServerEnvCases {
        Write-HexFile -Path $script:serverEnv -Hex $Hex
        $r = Resolve-AppPorts -ServerEnvPath $script:serverEnv -ViteEnvDir $script:portDir -Environment @{}
        $r.Server | Should -Be $Expected
        $r.Frontend | Should -Be 5173
    }

    It 'server.env <Name>: stop-app''s Get-ConfiguredServerPort agrees (or $null when nothing valid)' -ForEach $script:ServerEnvCases {
        Write-HexFile -Path $script:serverEnv -Hex $Hex
        $want = if ($Raw -match '^\+?\d+$') { $Expected } else { $null }
        Get-ConfiguredServerPort -ServerEnvPath $script:serverEnv | Should -Be $want
    }

    It 'vite <Name>: Resolve-AppPorts waits on the port Vite''s loadEnv gives the frontend (raw <Raw>)' -ForEach $script:ViteEnvCases {
        foreach ($f in $Files.Keys) { Write-HexFile -Path (Join-Path $script:portDir $f) -Hex $Files[$f] }
        $r = Resolve-AppPorts -ServerEnvPath $script:serverEnv -ViteEnvDir $script:portDir -Environment @{}
        $r.Frontend | Should -Be $Expected
        $r.Server | Should -Be 8080
    }

    It 'vite <Name>: stop-app''s Get-ConfiguredVitePort over Get-ViteEnvFiles agrees (or $null when nothing valid)' -ForEach $script:ViteEnvCases {
        foreach ($f in $Files.Keys) { Write-HexFile -Path (Join-Path $script:portDir $f) -Hex $Files[$f] }
        $want = if ($Raw -match '^\+?\d+$') { $Expected } else { $null }
        Get-ConfiguredVitePort -EnvLocalPath (Get-ViteEnvFiles -Dir $script:portDir) | Should -Be $want
    }

    It 'falls back to 8080 / 5173 when both files are missing' {
        $r = Resolve-AppPorts -ServerEnvPath $script:serverEnv -ViteEnvDir $script:portDir -Environment @{}
        $r.Server | Should -Be 8080
        $r.Frontend | Should -Be 5173
    }

    It 'uses LAN_HTTPS_PORT (default 8443) in LAN mode and ignores PORT' {
        Write-TextFile -Path $script:serverEnv -Text "PORT=8140`n"
        $r = Resolve-AppPorts -ServerEnvPath $script:serverEnv -ViteEnvDir $script:portDir -LanHttps $true -Environment @{}
        $r.Server | Should -Be 8443
        Write-TextFile -Path $script:serverEnv -Text "PORT=8140`nLAN_HTTPS_PORT=8453 # lan`n"
        $r = Resolve-AppPorts -ServerEnvPath $script:serverEnv -ViteEnvDir $script:portDir -LanHttps $true -Environment @{}
        $r.Server | Should -Be 8453
    }

    It 'lets a real environment variable beat every file' {
        Write-TextFile -Path $script:serverEnv -Text "PORT=8140`n"
        Write-TextFile -Path (Join-Path $script:portDir '.env.development.local') -Text "VITE_PORT=5233`n"
        $r = Resolve-AppPorts -ServerEnvPath $script:serverEnv -ViteEnvDir $script:portDir -Environment @{ PORT = '8200'; VITE_PORT = '5300' }
        $r.Server | Should -Be 8200
        $r.Frontend | Should -Be 5300
    }

    # The proxy half of the readiness gate: vite.config.ts targets
    # Number(env.VITE_API_PORT ?? env.PORT ?? (useHttps ? 8443 : 8080)) over the
    # ROOT env-file chain + process.env. It never reads server\.env's PORT or
    # LAN_HTTPS_PORT, so it can differ from the port the server binds (the review
    # of the first fix held the two halves equal by construction).
    It 'ApiProxy is the default 8080 / 8443 when no root env file names one, whatever server.env says' {
        Write-TextFile -Path $script:serverEnv -Text "PORT=8140`n"
        $r = Resolve-AppPorts -ServerEnvPath $script:serverEnv -ViteEnvDir $script:portDir -Environment @{}
        $r.Server | Should -Be 8140
        $r.ApiProxy | Should -Be 8080
        $r = Resolve-AppPorts -ServerEnvPath $script:serverEnv -ViteEnvDir $script:portDir -LanHttps $true -Environment @{}
        $r.ApiProxy | Should -Be 8443
    }

    It 'ApiProxy follows PORT from the root env chain, and VITE_API_PORT beats it' {
        Write-TextFile -Path $script:serverEnv -Text "PORT=8140`n"
        Write-TextFile -Path (Join-Path $script:portDir '.env.local') -Text "PORT=8140`n"
        (Resolve-AppPorts -ServerEnvPath $script:serverEnv -ViteEnvDir $script:portDir -Environment @{}).ApiProxy | Should -Be 8140
        Write-TextFile -Path (Join-Path $script:portDir '.env.development') -Text "VITE_API_PORT=8150`n"
        (Resolve-AppPorts -ServerEnvPath $script:serverEnv -ViteEnvDir $script:portDir -Environment @{}).ApiProxy | Should -Be 8150
    }

    It 'ApiProxy matches the server for a port-slot worktree (wt-new writes PORT and VITE_API_PORT to .env.local)' {
        Write-TextFile -Path $script:serverEnv -Text "PORT=8090`n"
        Write-TextFile -Path (Join-Path $script:portDir '.env.local') -Text "VITE_PORT=5183`nVITE_API_PORT=8090`nPORT=8090`n"
        $r = Resolve-AppPorts -ServerEnvPath $script:serverEnv -ViteEnvDir $script:portDir -Environment @{}
        $r.ApiProxy | Should -Be $r.Server
    }

    It 'ApiProxy ignores LAN_HTTPS_PORT (the LAN twin) and reads a real environment variable first' {
        Write-TextFile -Path $script:serverEnv -Text "LAN_HTTPS=1`nLAN_HTTPS_PORT=8453`n"
        $r = Resolve-AppPorts -ServerEnvPath $script:serverEnv -ViteEnvDir $script:portDir -LanHttps $true -Environment @{}
        $r.Server | Should -Be 8453
        $r.ApiProxy | Should -Be 8443
        Write-TextFile -Path (Join-Path $script:portDir '.env.local') -Text "VITE_API_PORT=8453`n"
        (Resolve-AppPorts -ServerEnvPath $script:serverEnv -ViteEnvDir $script:portDir -LanHttps $true -Environment @{}).ApiProxy | Should -Be 8453
        (Resolve-AppPorts -ServerEnvPath $script:serverEnv -ViteEnvDir $script:portDir -LanHttps $true -Environment @{ VITE_API_PORT = '8500' }).ApiProxy | Should -Be 8500
    }

    It 'ApiProxy reads VITE_API_PORT case-sensitively, like Vite (a lowercase key is not an assignment)' {
        Write-TextFile -Path (Join-Path $script:portDir '.env.local') -Text "vite_api_port=8150`n"
        (Resolve-AppPorts -ServerEnvPath $script:serverEnv -ViteEnvDir $script:portDir -Environment @{}).ApiProxy | Should -Be 8080
    }

    # A root `port=` is not an assignment to Vite (its env object is case-sensitive),
    # and the source pin alone cannot tell: dropping -CaseSensitiveKey from the PORT
    # fallback leaves every other case green.
    It 'ApiProxy ignores a lowercase root port= (Vite reads PORT case-sensitively)' {
        Write-TextFile -Path (Join-Path $script:portDir '.env.local') -Text "port=8140`n"
        (Resolve-AppPorts -ServerEnvPath $script:serverEnv -ViteEnvDir $script:portDir -Environment @{}).ApiProxy | Should -Be 8080
    }

    # Resolve-AppPorts' DEFAULT path (no -Environment) is the one start-app.ps1
    # really calls. The on-box recipe (docs/testing/onbox-2026-12-11/M4A-rerun-logs/
    # start.ps1) sets PORT / VITE_API_PORT in the process, over a slot's .env.local.
    It 'reads PORT / VITE_API_PORT from the real process environment over the files (default path)' {
        Write-TextFile -Path $script:serverEnv -Text "PORT=8410`n"
        Write-TextFile -Path (Join-Path $script:portDir '.env.local') -Text "VITE_API_PORT=8410`nPORT=8410`n"
        $env:PORT = '8160'
        $env:VITE_API_PORT = '8160'
        $r = Resolve-AppPorts -ServerEnvPath $script:serverEnv -ViteEnvDir $script:portDir
        $r.Server | Should -Be 8160
        $r.ApiProxy | Should -Be 8160
        $r.ApiProxySource.Origin | Should -Be 'the process environment'
    }

    # vite.config.ts: useHttps = env.VITE_HTTPS === '1' || process.env.VITE_HTTPS === '1',
    # `env` being the root chain + process env; the default target is 8443 then.
    It 'ApiProxyHttps follows VITE_HTTPS from the root chain or the real environment, not only LAN mode' {
        $r = Resolve-AppPorts -ServerEnvPath $script:serverEnv -ViteEnvDir $script:portDir -Environment @{}
        $r.ApiProxyHttps | Should -BeFalse
        Write-TextFile -Path (Join-Path $script:portDir '.env.local') -Text "VITE_HTTPS=1`n"
        $r = Resolve-AppPorts -ServerEnvPath $script:serverEnv -ViteEnvDir $script:portDir -Environment @{}
        $r.ApiProxyHttps | Should -BeTrue
        $r.ApiProxy | Should -Be 8443
        $r.ApiProxyHttpsSource | Should -Be (Join-Path $script:portDir '.env.local')
        # -Force: pwsh on Linux treats a dot-file as hidden, and Remove-Item refuses it without.
        Remove-Item (Join-Path $script:portDir '.env.local') -Force
        $r = Resolve-AppPorts -ServerEnvPath $script:serverEnv -ViteEnvDir $script:portDir -Environment @{ VITE_HTTPS = '1' }
        $r.ApiProxyHttps | Should -BeTrue
        $r.ApiProxyHttpsSource | Should -Be 'the process environment'
        (Resolve-AppPorts -ServerEnvPath $script:serverEnv -ViteEnvDir $script:portDir -Environment @{ VITE_HTTPS = '0' }).ApiProxyHttps | Should -BeFalse
        (Resolve-AppPorts -ServerEnvPath $script:serverEnv -ViteEnvDir $script:portDir -LanHttps $true -Environment @{}).ApiProxyHttps | Should -BeTrue
    }

    It 'reads VITE_HTTPS from the real process environment on the default path' {
        $env:VITE_HTTPS = '1'
        (Resolve-AppPorts -ServerEnvPath $script:serverEnv -ViteEnvDir $script:portDir).ApiProxyHttps | Should -BeTrue
    }

    # `??` falls through only an UNSET key: a blank or non-numeric VITE_API_PORT is
    # what Vite uses (Number('') is 0, so it proxies to :0), never PORT.
    It 'treats a set-but-invalid VITE_API_PORT as the proxy target, not as unset' -ForEach @(
        @{ Body = "VITE_API_PORT=`n"; Shown = '' }
        @{ Body = "VITE_API_PORT=abc`n"; Shown = 'abc' }
    ) {
        Write-TextFile -Path (Join-Path $script:portDir '.env.local') -Text ($Body + "PORT=8140`n")
        $r = Resolve-AppPorts -ServerEnvPath $script:serverEnv -ViteEnvDir $script:portDir -Environment @{}
        $r.ApiProxy | Should -BeNullOrEmpty
        $r.ApiProxySource.Key | Should -Be 'VITE_API_PORT'
        $r.ApiProxySource.Value | Should -Be $Shown
    }

    It 'falls through an unset VITE_API_PORT to PORT, and records PORT as the source' {
        Write-TextFile -Path (Join-Path $script:portDir '.env.development.local') -Text "PORT=8150`n"
        $r = Resolve-AppPorts -ServerEnvPath $script:serverEnv -ViteEnvDir $script:portDir -Environment @{}
        $r.ApiProxy | Should -Be 8150
        $r.ApiProxySource.Key | Should -Be 'PORT'
        $r.ApiProxySource.Origin | Should -Be (Join-Path $script:portDir '.env.development.local')
    }

    It 'falls back to the default for an invalid real environment variable too' {
        $r = Resolve-AppPorts -ServerEnvPath $script:serverEnv -ViteEnvDir $script:portDir -Environment @{ PORT = 'abc'; VITE_PORT = '0' }
        $r.Server | Should -Be 8080
        $r.Frontend | Should -Be 5173
    }
}

# #5785 -- the paired test above drives Resolve-AppPorts, which a call site that
# stopped USING it would sail past (restoring the hard-coded ports left the
# first version of this suite fully green). Pin the call site itself, as the
# $runDir pin in log-utils.Tests.ps1 (#2632 N35) and Get-PortsToSweep (N34) do.
Describe 'start-app.ps1 waits on the resolved ports (#5785)' {
    BeforeAll {
        $script:startSource = Get-Content (Join-Path $PSScriptRoot "..\start-app.ps1") -Raw
    }

    It 'resolves its ports through Resolve-AppPorts' {
        $script:startSource | Should -Match '\$appPorts\s*=\s*Resolve-AppPorts\b'
        $script:startSource | Should -Match '\$serverPort\s*=\s*\$appPorts\.Server\b'
        $script:startSource | Should -Match '\$frontendPort\s*=\s*\$appPorts\.Frontend\b'
    }

    It 'gives each $services entry the resolved port, never a literal' {
        $script:startSource | Should -Match 'Name\s*=\s*"frontend"\s+Port\s*=\s*\$frontendPort\b'
        $script:startSource | Should -Match 'Name\s*=\s*"server"\s+Port\s*=\s*\$serverPort\b'
        $script:startSource | Should -Not -Match '\bPort\s*=\s*(5173|8080|8443)\b'
        $script:startSource | Should -Not -Match '\$serverPort\s*=\s*if\s*\(\$lanHttps\)'
    }
}

# #5785 pass 2 -- `[READY]` was printed for a stack whose Vite /api proxy
# (VITE_API_PORT ?? PORT from the ROOT env files, default 8080 / 8443; never
# server\.env, never LAN_HTTPS_PORT) targeted a port the server was not on. The
# launcher must refuse to start in that case, naming both ports and the fix.
# Run for real in a scratch checkout: the check sits before any service starts,
# so nothing is spawned.
Describe 'start-app.ps1 refuses a proxy/server port mismatch (#5785)' {
    BeforeAll {
        function Invoke-StartAppScratch {
            param([string]$ServerEnv, [hashtable]$RootFiles = @{}, [hashtable]$ProcessEnv = @{}, [string[]]$CertFiles = @())
            $root = Join-Path ([IO.Path]::GetTempPath()) ("start-app-mismatch-" + [guid]::NewGuid().ToString('N'))
            $saved = @{}
            try {
                New-Item -ItemType Directory -Path (Join-Path $root 'scripts') -Force | Out-Null
                New-Item -ItemType Directory -Path (Join-Path $root 'server') -Force | Out-Null
                Copy-Item (Join-Path $PSScriptRoot '..\start-app.ps1') (Join-Path $root 'scripts')
                Copy-Item (Join-Path $PSScriptRoot '..\lib') (Join-Path $root 'scripts\lib') -Recurse
                Set-Content -LiteralPath (Join-Path $root 'package.json') -Value '{"version":"0.0.0"}'
                [System.IO.File]::WriteAllText((Join-Path $root 'server\.env'), $ServerEnv)
                foreach ($f in $RootFiles.Keys) { [System.IO.File]::WriteAllText((Join-Path $root $f), $RootFiles[$f]) }
                foreach ($cf in $CertFiles) {
                    New-Item -ItemType Directory -Path (Join-Path $root '.run\certs') -Force | Out-Null
                    [System.IO.File]::WriteAllText((Join-Path $root ".run\certs\$cf"), '')
                }
                foreach ($k in 'PORT', 'VITE_PORT', 'VITE_API_PORT', 'LAN_HTTPS_PORT', 'LAN_HTTPS', 'VITE_HTTPS', 'APP_RUN_DIR', 'NODE_ENV') {
                    $saved[$k] = [Environment]::GetEnvironmentVariable($k)
                    [Environment]::SetEnvironmentVariable($k, $null)
                }
                foreach ($k in $ProcessEnv.Keys) { [Environment]::SetEnvironmentVariable($k, $ProcessEnv[$k]) }
                # The ffmpeg preflight is the first thing after the port gate, so a
                # run that PASSES the gate stops there and starts nothing. Take
                # ffmpeg off the child's PATH so that holds on a box that has it.
                $savedPath = $env:PATH
                $env:PATH = (($env:PATH -split [IO.Path]::PathSeparator) | Where-Object {
                    $_ -and -not (Test-Path -Path (Join-Path $_ 'ffmpeg*') -PathType Leaf)
                }) -join [IO.Path]::PathSeparator
                $shell = (Get-Process -Id $PID).Path
                $out = & $shell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'scripts\start-app.ps1') 2>&1 | Out-String
                return [pscustomobject]@{ Output = $out; ExitCode = $LASTEXITCODE }
            } finally {
                if ($null -ne $savedPath) { $env:PATH = $savedPath }
                foreach ($k in $saved.Keys) { [Environment]::SetEnvironmentVariable($k, $saved[$k]) }
                Remove-Item -Recurse -Force $root -ErrorAction SilentlyContinue
            }
        }
    }

    It 'fails, naming both ports and the fix, when only server.env moves PORT' {
        $r = Invoke-StartAppScratch -ServerEnv "PORT=8140`r`n"
        $r.ExitCode | Should -Be 1
        $r.Output | Should -Match '\[FAIL\]'
        $r.Output | Should -Match ':8080'
        $r.Output | Should -Match ':8140'
        $r.Output | Should -Match 'VITE_API_PORT'
        $r.Output | Should -Match '\.env\.local'
        $r.Output | Should -Not -Match '\[READY\]'
    }

    It 'fails the LAN twin: LAN_HTTPS_PORT moved, the proxy still targets 8443' {
        $r = Invoke-StartAppScratch -ServerEnv "LAN_HTTPS=1`r`nLAN_HTTPS_PORT=8453`r`n" -CertFiles 'lan-cert.pem','lan-key.pem'
        $r.ExitCode | Should -Be 1
        $r.Output | Should -Match '\[FAIL\]'
        $r.Output | Should -Match ':8443'
        $r.Output | Should -Match ':8453'
        $r.Output | Should -Not -Match '\[READY\]'
    }

    It 'fails when VITE_API_PORT in the root env points elsewhere than the server' {
        $r = Invoke-StartAppScratch -ServerEnv "PORT=8140`r`n" -RootFiles @{ '.env.local' = "VITE_API_PORT=8150`r`n" }
        $r.ExitCode | Should -Be 1
        $r.Output | Should -Match ':8150'
        $r.Output | Should -Match ':8140'
        $r.Output | Should -Match 'VITE_API_PORT=8150 comes from .*\.env\.local'
    }

    It 'names a process-environment VITE_API_PORT as the winner when it is set over a slot' {
        $r = Invoke-StartAppScratch -ServerEnv "PORT=8410`r`n" -RootFiles @{ '.env.local' = "VITE_API_PORT=8410`r`nPORT=8410`r`n" } -ProcessEnv @{ VITE_API_PORT = '8160' }
        $r.ExitCode | Should -Be 1
        $r.Output | Should -Match ':8160'
        $r.Output | Should -Match ':8410'
        $r.Output | Should -Match 'VITE_API_PORT=8160 comes from the process environment'
    }

    It 'names the slot''s VITE_API_PORT, not PORT, when only $env:PORT moves the server' {
        $r = Invoke-StartAppScratch -ServerEnv "PORT=8410`r`n" -RootFiles @{ '.env.local' = "VITE_API_PORT=8410`r`nPORT=8410`r`n" } -ProcessEnv @{ PORT = '8160' }
        $r.ExitCode | Should -Be 1
        $r.Output | Should -Match 'VITE_API_PORT=8410 comes from .*\.env\.local'
        $r.Output | Should -Not -Match '\(or PORT='
    }

    It 'fails when VITE_HTTPS=1 reaches Vite outside LAN mode (the proxy would go over https)' {
        $r = Invoke-StartAppScratch -ServerEnv "PORT=8140`r`n" -RootFiles @{ '.env.local' = "VITE_HTTPS=1`r`nVITE_API_PORT=8140`r`n" }
        $r.ExitCode | Should -Be 1
        $r.Output | Should -Match 'VITE_HTTPS=1 \(from .*\.env\.local\)'
        $r.Output | Should -Not -Match '\[READY\]'
    }

    It 'fails when VITE_API_PORT is set but blank (Vite proxies to :0, it does not fall through to PORT)' {
        $r = Invoke-StartAppScratch -ServerEnv "PORT=8140`r`n" -RootFiles @{ '.env.local' = "VITE_API_PORT=`r`nPORT=8140`r`n" }
        $r.ExitCode | Should -Be 1
        $r.Output | Should -Match "reads VITE_API_PORT=''"
    }

    It 'counts a trailing comment on LAN_HTTPS=1 as LAN mode (#5806)' {
        $r = Invoke-StartAppScratch -ServerEnv ('LAN_HTTPS=1 # phone' + "`r`nLAN_HTTPS_PORT=8453`r`n") -CertFiles 'lan-cert.pem','lan-key.pem'
        $r.ExitCode | Should -Be 1
        $r.Output | Should -Match '\[FAIL\]'
        $r.Output | Should -Match ':8443'
        $r.Output | Should -Match ':8453'
        $r.Output | Should -Not -Match '\[READY\]'
    }

    It 'counts an export prefix and quotes on LAN_HTTPS as LAN mode (#5806)' {
        $r = Invoke-StartAppScratch -ServerEnv "export LAN_HTTPS='1'`r`nLAN_HTTPS_PORT=8453`r`n" -CertFiles 'lan-cert.pem','lan-key.pem'
        $r.ExitCode | Should -Be 1
        $r.Output | Should -Match '\[FAIL\]'
        $r.Output | Should -Match ':8443'
        $r.Output | Should -Match ':8453'
        $r.Output | Should -Not -Match '\[READY\]'
    }

    It 'counts a process-environment LAN_HTTPS=1 with no file entry as LAN mode (#5806)' {
        $r = Invoke-StartAppScratch -ServerEnv "LAN_HTTPS_PORT=8453`r`n" -ProcessEnv @{ LAN_HTTPS = '1' } -CertFiles 'lan-cert.pem','lan-key.pem'
        $r.ExitCode | Should -Be 1
        $r.Output | Should -Match '\[FAIL\]'
        $r.Output | Should -Match ':8443'
        $r.Output | Should -Match ':8453'
        $r.Output | Should -Not -Match '\[READY\]'
    }

    It 'lets a process-environment LAN_HTTPS=0 beat the file (#5806)' {
        $r = Invoke-StartAppScratch -ServerEnv "LAN_HTTPS=1`r`nLAN_HTTPS_PORT=8453`r`n" -ProcessEnv @{ LAN_HTTPS = '0' } -CertFiles 'lan-cert.pem','lan-key.pem'
        $r.Output | Should -Match 'ffmpeg not found on PATH'
        $r.Output | Should -Not -Match 'proxy would target'
        $r.Output | Should -Not -Match '\[LAN\]'
    }

    It 'does not treat LAN_HTTPS=10 as LAN mode: only the exact value 1 counts (#5806)' {
        $r = Invoke-StartAppScratch -ServerEnv "LAN_HTTPS=10`r`nLAN_HTTPS_PORT=8453`r`n" -CertFiles 'lan-cert.pem','lan-key.pem'
        $r.Output | Should -Match 'ffmpeg not found on PATH'
        $r.Output | Should -Not -Match 'proxy would target'
        $r.Output | Should -Not -Match '\[LAN\]'
    }

    It 'serves HTTP on PORT and passes the gate when LAN is requested but no certs exist (#5806)' {
        $r = Invoke-StartAppScratch -ServerEnv "LAN_HTTPS=1`r`nPORT=8140`r`n" -RootFiles @{ '.env.local' = "VITE_API_PORT=8140`r`n" }
        $r.Output | Should -Match 'ffmpeg not found on PATH'
        $r.Output | Should -Match '\[WARN\].*install:cert-mobile'
        $r.Output | Should -Match ':8140'
        # BIND_HOST / HOST move the bind, so "this computer only" holds by default only.
        $r.Output | Should -Match '\[WARN\].*by default.*only this computer'
        $r.Output | Should -Not -Match 'proxy would target'
        $r.Output | Should -Not -Match 'VITE_HTTPS=1 \(from'
        $r.Output | Should -Not -Match '\[LAN\]'
        $r.Output | Should -Not -Match '\[READY\]'
    }

    It 'warns naming :8080 and skips the LAN banner on default ports with no certs (#5806)' {
        $r = Invoke-StartAppScratch -ServerEnv "LAN_HTTPS=1`r`n"
        $r.Output | Should -Match 'ffmpeg not found on PATH'
        $r.Output | Should -Match '\[WARN\].*:8080'
        $r.Output | Should -Not -Match 'proxy would target'
        $r.Output | Should -Not -Match '\[LAN\]'
    }

    It 'treats a process-environment LAN request with no certs as plain HTTP (#5806)' {
        $r = Invoke-StartAppScratch -ServerEnv "PORT=8140`r`n" -RootFiles @{ '.env.local' = "VITE_API_PORT=8140`r`n" } -ProcessEnv @{ LAN_HTTPS = '1' }
        $r.Output | Should -Match 'ffmpeg not found on PATH'
        $r.Output | Should -Match '\[WARN\].*install:cert-mobile'
        $r.Output | Should -Not -Match 'proxy would target'
    }

    It 'needs BOTH cert files: the cert alone is not enough (#5806)' {
        $r = Invoke-StartAppScratch -ServerEnv "LAN_HTTPS=1`r`nPORT=8140`r`n" -RootFiles @{ '.env.local' = "VITE_API_PORT=8140`r`n" } -CertFiles 'lan-cert.pem'
        $r.Output | Should -Match 'ffmpeg not found on PATH'
        $r.Output | Should -Match '\[WARN\].*install:cert-mobile'
        $r.Output | Should -Not -Match 'proxy would target'
    }

    It 'needs BOTH cert files: the key alone is not enough (#5806)' {
        $r = Invoke-StartAppScratch -ServerEnv "LAN_HTTPS=1`r`nPORT=8140`r`n" -RootFiles @{ '.env.local' = "VITE_API_PORT=8140`r`n" } -CertFiles 'lan-key.pem'
        $r.Output | Should -Match 'ffmpeg not found on PATH'
        $r.Output | Should -Match '\[WARN\].*install:cert-mobile'
        $r.Output | Should -Not -Match 'proxy would target'
    }

    It 'turns LAN on with no warning when both certs exist (#5806)' {
        $r = Invoke-StartAppScratch -ServerEnv "LAN_HTTPS=1`r`n" -CertFiles 'lan-cert.pem','lan-key.pem'
        $r.Output | Should -Match 'ffmpeg not found on PATH'
        $r.Output | Should -Match '\[LAN\]'
        $r.Output | Should -Match 'server HTTPS :8443'
        $r.Output | Should -Not -Match '\[WARN\]'
        $r.Output | Should -Not -Match 'install:cert-mobile'
    }

    It 'prints no warning when LAN was not requested and there are no certs (#5806)' {
        $r = Invoke-StartAppScratch -ServerEnv "PORT=8140`r`n" -RootFiles @{ '.env.local' = "VITE_API_PORT=8140`r`n" }
        $r.Output | Should -Match 'ffmpeg not found on PATH'
        $r.Output | Should -Not -Match '\[WARN\]'
    }

    It 'prints no warning and no LAN banner when LAN was not requested but certs exist (#5806)' {
        $r = Invoke-StartAppScratch -ServerEnv "PORT=8140`r`n" -RootFiles @{ '.env.local' = "VITE_API_PORT=8140`r`n" } -CertFiles 'lan-cert.pem','lan-key.pem'
        $r.Output | Should -Match 'ffmpeg not found on PATH'
        $r.Output | Should -Not -Match '\[WARN\]'
        $r.Output | Should -Not -Match '\[LAN\]'
    }

    It 'finds the certs under APP_RUN_DIR, not only <repo>\.run (plan 250 invariant 4, #5806)' {
        $runDir = Join-Path ([IO.Path]::GetTempPath()) ("start-app-runroot-" + [guid]::NewGuid().ToString('N'))
        try {
            New-Item -ItemType Directory -Path (Join-Path $runDir 'certs') -Force | Out-Null
            foreach ($cf in 'lan-cert.pem', 'lan-key.pem') { [System.IO.File]::WriteAllText((Join-Path $runDir "certs\$cf"), '') }
            $r = Invoke-StartAppScratch -ServerEnv "LAN_HTTPS=1`r`n" -ProcessEnv @{ APP_RUN_DIR = $runDir }
            $r.Output | Should -Match 'ffmpeg not found on PATH'
            $r.Output | Should -Match '\[LAN\]'
            $r.Output | Should -Match 'server HTTPS :8443'
            $r.Output | Should -Not -Match '\[WARN\]'
        } finally {
            Remove-Item -Recurse -Force $runDir -ErrorAction SilentlyContinue
        }
    }

    # The server's isLanHttpsEnabled() reads an UNSET LAN_HTTPS as NODE_ENV === 'production'.
    It 'counts NODE_ENV=production with LAN_HTTPS unset as LAN when both certs exist (shell, #5806)' {
        $r = Invoke-StartAppScratch -ServerEnv "PORT=8140`r`n" -ProcessEnv @{ NODE_ENV = 'production' } -CertFiles 'lan-cert.pem','lan-key.pem'
        $r.Output | Should -Match 'ffmpeg not found on PATH'
        $r.Output | Should -Match '\[LAN\]'
        $r.Output | Should -Match 'server HTTPS :8443'
        $r.Output | Should -Not -Match '\[WARN\]'
    }

    It 'counts NODE_ENV=production in server/.env with LAN_HTTPS unset as LAN when both certs exist (#5806)' {
        $r = Invoke-StartAppScratch -ServerEnv "NODE_ENV=production`r`n" -CertFiles 'lan-cert.pem','lan-key.pem'
        $r.Output | Should -Match 'ffmpeg not found on PATH'
        $r.Output | Should -Match '\[LAN\]'
        $r.Output | Should -Match 'server HTTPS :8443'
        $r.Output | Should -Not -Match '\[WARN\]'
    }

    It 'falls back to HTTP with the WARN for NODE_ENV=production, LAN_HTTPS unset and no certs (#5806)' {
        $r = Invoke-StartAppScratch -ServerEnv "PORT=8140`r`n" -RootFiles @{ '.env.local' = "VITE_API_PORT=8140`r`n" } -ProcessEnv @{ NODE_ENV = 'production' }
        $r.Output | Should -Match 'ffmpeg not found on PATH'
        $r.Output | Should -Match '\[WARN\].*install:cert-mobile'
        $r.Output | Should -Not -Match 'proxy would target'
        $r.Output | Should -Not -Match '\[LAN\]'
    }

    It 'lets an explicit LAN_HTTPS=0 beat NODE_ENV=production (#5806)' {
        $r = Invoke-StartAppScratch -ServerEnv "LAN_HTTPS=0`r`nPORT=8140`r`n" -RootFiles @{ '.env.local' = "VITE_API_PORT=8140`r`n" } -ProcessEnv @{ NODE_ENV = 'production' } -CertFiles 'lan-cert.pem','lan-key.pem'
        $r.Output | Should -Match 'ffmpeg not found on PATH'
        $r.Output | Should -Not -Match '\[WARN\]'
        $r.Output | Should -Not -Match '\[LAN\]'
    }

    It 'does not treat NODE_ENV=development as LAN when LAN_HTTPS is unset (#5806)' {
        $r = Invoke-StartAppScratch -ServerEnv "PORT=8140`r`n" -RootFiles @{ '.env.local' = "VITE_API_PORT=8140`r`n" } -ProcessEnv @{ NODE_ENV = 'development' } -CertFiles 'lan-cert.pem','lan-key.pem'
        $r.Output | Should -Match 'ffmpeg not found on PATH'
        $r.Output | Should -Not -Match '\[WARN\]'
        $r.Output | Should -Not -Match '\[LAN\]'
    }

    # The server compares NODE_ENV === 'production' case-sensitively; PowerShell's -eq does not.
    It 'does not treat NODE_ENV=Production (wrong case) as LAN when LAN_HTTPS is unset (#5806)' {
        $r = Invoke-StartAppScratch -ServerEnv "NODE_ENV=Production`r`n" -CertFiles 'lan-cert.pem','lan-key.pem'
        $r.Output | Should -Match 'ffmpeg not found on PATH'
        $r.Output | Should -Not -Match '\[WARN\]'
        $r.Output | Should -Not -Match '\[LAN\]'
    }
}

# The PROCEED side. Every refusal above would also be produced by a gate that
# refuses everything (`$true -or ...`), so each setup that must get through is
# run for real too. They stop at the ffmpeg preflight, the first step after the
# gate (the helper takes ffmpeg off PATH), so nothing is started: the ffmpeg
# [FAIL] is the proof the port gate let the run through.
Describe 'start-app.ps1 gets past the port gate for a matching setup (#5785)' {
    BeforeAll {
        function Invoke-StartAppScratch {
            param([string]$ServerEnv, [hashtable]$RootFiles = @{}, [hashtable]$ProcessEnv = @{})
            $root = Join-Path ([IO.Path]::GetTempPath()) ("start-app-proceed-" + [guid]::NewGuid().ToString('N'))
            $saved = @{}
            $savedPath = $env:PATH
            try {
                New-Item -ItemType Directory -Path (Join-Path $root 'scripts') -Force | Out-Null
                New-Item -ItemType Directory -Path (Join-Path $root 'server') -Force | Out-Null
                Copy-Item (Join-Path $PSScriptRoot '..\start-app.ps1') (Join-Path $root 'scripts')
                Copy-Item (Join-Path $PSScriptRoot '..\lib') (Join-Path $root 'scripts\lib') -Recurse
                Set-Content -LiteralPath (Join-Path $root 'package.json') -Value '{"version":"0.0.0"}'
                if ($ServerEnv) { [System.IO.File]::WriteAllText((Join-Path $root 'server\.env'), $ServerEnv) }
                foreach ($f in $RootFiles.Keys) { [System.IO.File]::WriteAllText((Join-Path $root $f), $RootFiles[$f]) }
                foreach ($k in 'PORT', 'VITE_PORT', 'VITE_API_PORT', 'LAN_HTTPS_PORT', 'LAN_HTTPS', 'VITE_HTTPS', 'APP_RUN_DIR', 'NODE_ENV') {
                    $saved[$k] = [Environment]::GetEnvironmentVariable($k)
                    [Environment]::SetEnvironmentVariable($k, $null)
                }
                foreach ($k in $ProcessEnv.Keys) { [Environment]::SetEnvironmentVariable($k, $ProcessEnv[$k]) }
                $env:PATH = (($env:PATH -split [IO.Path]::PathSeparator) | Where-Object {
                    $_ -and -not (Test-Path -Path (Join-Path $_ 'ffmpeg*') -PathType Leaf)
                }) -join [IO.Path]::PathSeparator
                $shell = (Get-Process -Id $PID).Path
                $out = & $shell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'scripts\start-app.ps1') 2>&1 | Out-String
                return [pscustomobject]@{ Output = $out; ExitCode = $LASTEXITCODE }
            } finally {
                $env:PATH = $savedPath
                foreach ($k in $saved.Keys) { [Environment]::SetEnvironmentVariable($k, $saved[$k]) }
                Remove-Item -Recurse -Force $root -ErrorAction SilentlyContinue
            }
        }
    }

    It 'proceeds for a plain checkout with no env files at all' {
        $r = Invoke-StartAppScratch -ServerEnv $null
        $r.Output | Should -Match 'ffmpeg not found on PATH'
        $r.Output | Should -Not -Match "proxy would target|VITE_HTTPS=1 \(from"
    }

    It 'proceeds for a wt-new slot worktree (server.env and .env.local agree on 8410)' {
        $r = Invoke-StartAppScratch -ServerEnv "PORT=8410`r`nLOCAL_TTS_PORT=9040`r`n" -RootFiles @{ '.env.local' = "VITE_PORT=5213`r`nVITE_API_PORT=8410`r`nPORT=8410`r`n" }
        $r.Output | Should -Match 'ffmpeg not found on PATH'
        $r.Output | Should -Not -Match "proxy would target|VITE_HTTPS=1 \(from"
    }

    It 'proceeds for the on-box recipe: PORT / VITE_API_PORT in the process env over a mismatching slot' {
        $r = Invoke-StartAppScratch -ServerEnv "PORT=8160`r`n" -RootFiles @{ '.env.local' = "VITE_API_PORT=8410`r`nPORT=8410`r`n" } -ProcessEnv @{ PORT = '8160'; VITE_API_PORT = '8160' }
        $r.Output | Should -Match 'ffmpeg not found on PATH'
        $r.Output | Should -Not -Match "proxy would target|VITE_HTTPS=1 \(from"
    }
}

# #5785 pass 3 -- the refusal names the variable and the file (or shell) that
# actually won, and the change that fixes it. The old text said "(or PORT=...)",
# which leaves a slot's VITE_API_PORT winning, so the refusal repeated.
Describe 'Get-ApiProxyMismatchMessage (#5785)' {
    BeforeAll {
        function New-Ports {
            param($Server = 8410, $Proxy, $Https = $false, $Source = $null, $HttpsSource = $null)
            [pscustomobject]@{ Server = $Server; Frontend = 5183; ApiProxy = $Proxy; ApiProxyHttps = $Https; ApiProxySource = $Source; ApiProxyHttpsSource = $HttpsSource }
        }
    }

    It 'returns $null when the proxy and the server agree' {
        Get-ApiProxyMismatchMessage -AppPorts (New-Ports -Proxy 8410) -LanHttps $false | Should -BeNullOrEmpty
    }

    It 'names the defaults and .env.local when nothing sets the proxy' {
        $m = Get-ApiProxyMismatchMessage -AppPorts (New-Ports -Proxy 8080) -LanHttps $false
        $m | Should -Match ':8080'
        $m | Should -Match ':8410'
        $m | Should -Match 'VITE_API_PORT=8410 in \.env\.local'
    }

    It 'points at the file that holds a winning VITE_API_PORT, not at .env.local' {
        $src = [pscustomobject]@{ Key = 'VITE_API_PORT'; Value = '8160'; Origin = 'C:\repo\.env.development.local' }
        $m = Get-ApiProxyMismatchMessage -AppPorts (New-Ports -Proxy 8160 -Source $src) -LanHttps $false
        $m | Should -Match 'VITE_API_PORT=8160 comes from C:\\repo\\\.env\.development\.local'
        $m | Should -Match 'Change it to VITE_API_PORT=8410 there'
        $m | Should -Not -Match '\(or PORT='
    }

    It 'tells a winning process-environment value to be reset or cleared' {
        $src = [pscustomobject]@{ Key = 'PORT'; Value = '8160'; Origin = 'the process environment' }
        $m = Get-ApiProxyMismatchMessage -AppPorts (New-Ports -Proxy 8160 -Source $src) -LanHttps $false
        $m | Should -Match 'PORT=8160 comes from the process environment'
        $m | Should -Match 'Remove-Item Env:PORT'
    }

    It 'for a winning root PORT offers VITE_API_PORT in .env.local, which beats it' {
        $src = [pscustomobject]@{ Key = 'PORT'; Value = '8150'; Origin = 'C:\repo\.env' }
        $m = Get-ApiProxyMismatchMessage -AppPorts (New-Ports -Proxy 8150 -Source $src) -LanHttps $false
        $m | Should -Match 'no VITE_API_PORT is set'
        $m | Should -Match 'set VITE_API_PORT=8410 in \.env\.local'
    }

    It 'names a set-but-invalid value' {
        $src = [pscustomobject]@{ Key = 'VITE_API_PORT'; Value = ''; Origin = 'C:\repo\.env.local' }
        $m = Get-ApiProxyMismatchMessage -AppPorts (New-Ports -Proxy $null -Source $src) -LanHttps $false
        $m | Should -Match "reads VITE_API_PORT=''"
        $m | Should -Match ':8410'
    }

    It 'names the VITE_HTTPS source when Vite would proxy over https to a plain-HTTP server' {
        $m = Get-ApiProxyMismatchMessage -AppPorts (New-Ports -Proxy 8410 -Https $true -HttpsSource 'the process environment') -LanHttps $false
        $m | Should -Match 'VITE_HTTPS=1 \(from the process environment\)'
        $m | Should -Match 'Remove-Item Env:VITE_HTTPS'
        $m = Get-ApiProxyMismatchMessage -AppPorts (New-Ports -Proxy 8410 -Https $true -HttpsSource 'C:\repo\.env.local') -LanHttps $false
        $m | Should -Match 'Remove VITE_HTTPS from C:\\repo\\\.env\.local'
    }
}

# Source pins: the surviving mutants of pass 2 (stop-app's env-file chain, a
# second $frontendPort assignment, the READY URL), each of which left the 104
# behavioural cases green.
Describe 'start-app.ps1 / stop-app.ps1 source pins (#5785 pass 2)' {
    BeforeAll {
        $script:startSrc = Get-Content (Join-Path $PSScriptRoot "..\start-app.ps1") -Raw
        $script:stopSrc = Get-Content (Join-Path $PSScriptRoot "..\stop-app.ps1") -Raw
    }

    It 'stop-app reads Vite''s whole env-file chain, not .env.local alone' {
        $script:stopSrc | Should -Match '\$viteEnvFiles\s*=\s*Get-ViteEnvFiles\b'
        $script:stopSrc | Should -Not -Match '\$viteEnvFiles\s*=\s*Join-Path'
    }

    It 'detects LAN_HTTPS through the shared env reader, not a file-only Select-String (#5806)' {
        $script:startSrc | Should -Match "Get-ConfiguredEnvEntry\s+-Key\s+'LAN_HTTPS'"
        $script:startSrc | Should -Not -Match "Select-String[^\r\n]*LAN_HTTPS"
    }

    It 'makes LAN effective only with both certs, and gates every LAN effect on it (#5806)' {
        $script:startSrc | Should -Match '\$lanHttps\s*=\s*\$lanRequested\s+-and\s+\$certsPresent'
        [regex]::Matches($script:startSrc, '\$env:VITE_HTTPS\s*=').Count | Should -Be 1
        $m = [regex]::Match($script:startSrc, 'if \(\$lanHttps\) \{(?<between>[^}]*?)\$env:VITE_HTTPS\s*=')
        $m.Success | Should -BeTrue
        $m.Groups['between'].Value | Should -Not -Match '\}'
        $m.Groups['between'].Value | Should -Not -Match 'if\s*\('
        $script:startSrc | Should -Match '\$frontendArgs\s*=\s*if \(\$lanHttps\)'
        $script:startSrc | Should -Not -Match '\$frontendArgs\s*=\s*if \(\$lanRequested\)'
        # The READY scheme and the already-running server's health probe follow the EFFECTIVE flag.
        $script:startSrc | Should -Match '\$readyProto\s*=\s*if \(\$lanHttps\)'
        $script:startSrc | Should -Match 'Get-ServedHealth\s+\$svc\.Port\s+\$lanHttps\b'
        # The request flag feeds only the effective flag and the warning.
        $script:startSrc | Should -Not -Match '\$readyProto\s*=\s*if \(\$lanRequested\)'
        $script:startSrc | Should -Not -Match 'Get-ServedHealth\s+\$svc\.Port\s+\$lanRequested'
    }

    It 'resolves the cert dir from the run dir (APP_RUN_DIR), never a hardcoded .run (#5806)' {
        $script:startSrc | Should -Match "\`$certDir\s*=\s*Join-Path\s+\`$runDir\s+'certs'"
        $script:startSrc | Should -Not -Match "\`$certDir\s*=\s*Join-Path\s+\`$repoRoot"
    }

    It 'assigns $frontendPort and $serverPort exactly once, from Resolve-AppPorts' {
        [regex]::Matches($script:startSrc, '\$frontendPort\s*=').Count | Should -Be 1
        [regex]::Matches($script:startSrc, '\$serverPort\s*=').Count | Should -Be 1
    }

    It 'prints the resolved frontend port in [READY], never a literal' {
        $script:startSrc | Should -Match '\[READY\][^\r\n]*localhost:\$\{frontendPort\}'
        $script:startSrc | Should -Not -Match '\[READY\][^\r\n]*5173'
    }

    It 'compares the proxy target with the server port before starting anything' {
        $script:startSrc | Should -Match '\$appPorts\.ApiProxy\s*-ne\s*\$serverPort'
        $script:startSrc.IndexOf('ApiProxy') | Should -BeLessThan $script:startSrc.IndexOf('$services = @(')
    }
}

# #5772 — stop-app.ps1 against a versioned install's two run dirs. Only
# Resolve-StopRunDirs had unit cover; these run the real script from a
# <install>\releases\v9.9.9 layout (launch.mjs beside releases\) and pin the
# three loops that consume its result: the pid-file loop, the second dir's
# owner-note port sweep and the dead-marker prune. Every pid is a real exited
# child, so Stop-ProcessTreeByLiveness answers 'gone' and taskkill never runs.
Describe 'stop-app.ps1 across a versioned install run dirs (#5772)' {
    BeforeAll {
        function script:Invoke-StopInInstall([scriptblock]$Seed) {
            $base = Join-Path ([IO.Path]::GetTempPath()) ("stop-app-inst-" + [guid]::NewGuid().ToString('N'))
            $savedEnv = @{}
            try {
                $inst = Join-Path $base 'inst'
                $release = Join-Path $inst 'releases\v9.9.9'
                New-Item -ItemType Directory -Path (Join-Path $release 'scripts') -Force | Out-Null
                Set-Content -LiteralPath (Join-Path $inst 'launch.mjs') -Value '// stub'
                Copy-Item (Join-Path $PSScriptRoot '..\stop-app.ps1') (Join-Path $release 'scripts')
                Copy-Item (Join-Path $PSScriptRoot '..\lib') (Join-Path $release 'scripts\lib') -Recurse
                $instRun = Join-Path $inst '.run'
                $relRun = Join-Path $release '.run'
                New-Item -ItemType Directory -Path $instRun, $relRun -Force | Out-Null
                $shell = (Get-Process -Id $PID).Path
                $deadPid = {
                    $p = Start-Process $shell -ArgumentList @('-NoProfile', '-Command', 'exit 0') -PassThru
                    $p.WaitForExit()
                    $p.Id
                }
                foreach ($k in 'PORT', 'VITE_PORT', 'LOCAL_TTS_PORT', 'APP_RUN_DIR') {
                    $savedEnv[$k] = [Environment]::GetEnvironmentVariable($k)
                    [Environment]::SetEnvironmentVariable($k, $null)
                }
                $ctx = @{ InstRun = $instRun; RelRun = $relRun; NewDeadPid = $deadPid }
                & $Seed $ctx
                $out = & $shell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $release 'scripts\stop-app.ps1') 2>&1 | Out-String
                return @{ Out = $out; InstRun = $instRun; RelRun = $relRun; Ctx = $ctx }
            } finally {
                foreach ($k in $savedEnv.Keys) { [Environment]::SetEnvironmentVariable($k, $savedEnv[$k]) }
            }
        }
    }

    It 'handles the pid files of BOTH run dirs (pid loop)' {
        $r = $null
        try {
            $r = Invoke-StopInInstall {
                param($c)
                $c.A = & $c.NewDeadPid
                $c.B = & $c.NewDeadPid
                Set-Content -LiteralPath (Join-Path $c.InstRun 'server.pid') -Value $c.A
                Set-Content -LiteralPath (Join-Path $c.RelRun 'tts.pid') -Value $c.B
            }
            $r.Out | Should -Match "\[GONE\] server pid=$($r.Ctx.A)\b"
            $r.Out | Should -Match "\[GONE\] tts pid=$($r.Ctx.B)\b"
            Test-Path -LiteralPath (Join-Path $r.InstRun 'server.pid') | Should -BeFalse
            Test-Path -LiteralPath (Join-Path $r.RelRun 'tts.pid') | Should -BeFalse
        } finally { if ($r) { Remove-Item -Recurse -Force (Split-Path -Parent (Split-Path -Parent $r.InstRun)) -ErrorAction SilentlyContinue } }
    }

    It 'prunes a dead server owner marker in the release run dir (prune loop)' {
        $r = $null
        try {
            $r = Invoke-StopInInstall {
                param($c)
                $c.A = & $c.NewDeadPid
                $c.Marker = Join-Path $c.RelRun 'server.owner.18081.json'
                Set-Content -LiteralPath $c.Marker -Value ('{"pid":' + $c.A + ',"port":18081,"https":true,"startedAt":"2026-01-01T00:00:00.000Z"}')
            }
            Test-Path -LiteralPath $r.Ctx.Marker | Should -BeFalse
        } finally { if ($r) { Remove-Item -Recurse -Force (Split-Path -Parent (Split-Path -Parent $r.InstRun)) -ErrorAction SilentlyContinue } }
    }

    It 'resolves a port from the release run dir owner note (second-dir sweep)' {
        $r = $null
        try {
            $r = Invoke-StopInInstall {
                param($c)
                Set-Content -LiteralPath (Join-Path $c.RelRun 'tts.owner.18999.json') -Value '{"pid":1,"ppid":1,"port":18999,"startedAt":"2026-08-25T00:00:00.000Z"}'
            }
            $r.Out | Should -Match '\[OK\] nothing to stop'
            $r.Out | Should -Not -Match 'no ports resolved'
        } finally { if ($r) { Remove-Item -Recurse -Force (Split-Path -Parent (Split-Path -Parent $r.InstRun)) -ErrorAction SilentlyContinue } }
    }
}

# Get-GoldenBlessPytestArgs -- pure helper extracted from
# server\tts-sidecar\run-golden-tests.ps1 (#1994 review) so its bare-bless
# guard is unit-testable without running the real script (which needs a
# bootstrapped venv AND actual engine weights present to reach this logic --
# scripts\tests\run-golden-tests.Tests.ps1's stub-module harness deliberately
# stops at the earlier "no golden weights found" SKIP and never reaches it).
#
# Builds the base pytest argv for a golden-audio Suite A run; the runner's two
# pytest processes get their argv from it (Get-GoldenSplitPytestArgs below).
# A bare bless (GOLDEN_BLESS set, no caller-supplied -k) must not silently
# re-bless qwen-duration-baseline.json alongside kokoro-baseline.json /
# instruct-baseline.json -- Qwen duration requires an explicit selector -- so
# this appends `-k 'not qwen_duration'` in that one case, and only that case.
#
# Three shapes this must get right (all found by review after earlier
# versions shipped):
#   1. "set" must mean what Python's own GOLDEN_BLESS predicate means
#      (`in ("1", "true", "TRUE")`), not PowerShell's default
#      any-non-empty-string truthiness -- '0' is PowerShell-truthy but
#      Python-false, so a plain -and would wrongly deselect Qwen duration
#      from an ordinary (non-bless) assertion run.
#   2. that same comparison must be CASE-SENSITIVE, matching Python's
#      literal tuple membership test exactly -- PowerShell's `-in` is
#      case-INsensitive by default, so `$env:GOLDEN_BLESS = 'True'`
#      (PowerShell's own `[string]$true` cast) would match `-in @('1',
#      'true', 'TRUE')` even though Python's `in ("1", "true", "TRUE")`
#      does not treat "True" (capital T only) as set. `-cin` closes this.
#   3. a caller-supplied -k can arrive as a separate token (`-k`, `EXPR`) OR
#      pytest's attached short-option form (`-kEXPR`) -- checking only the
#      separate-token form misses the attached one, and (verified against a
#      real pytest) the LAST -k on the command line wins, so appending a
#      second `-k 'not qwen_duration'` after a caller's `-kqwen_duration`
#      would silently re-bless Kokoro/instruct instead of Qwen duration --
#      the opposite of what the caller asked for.
#
# ASCII-only by design (see CLAUDE.md / feedback_powershell_ascii_only).

function Get-GoldenBlessPytestArgs {
    param(
        [Parameter(Mandatory)][string]$TestsDir,
        [Parameter(Mandatory)][AllowEmptyCollection()][string[]]$CallerArgs,
        [AllowNull()][string]$GoldenBlessEnvValue
    )

    $blessing = $GoldenBlessEnvValue -cin @('1', 'true', 'TRUE')
    $hasKFilter = ($CallerArgs | Where-Object { $_ -eq '-k' -or $_ -match '^-k\S' }) -ne $null

    $pytestArgs = @($TestsDir, '-m', 'golden', '--tb=short', '-q', '-rs') + $CallerArgs
    if ($blessing -and -not $hasKFilter) {
        $pytestArgs += @('-k', 'not qwen_duration')
    }
    return $pytestArgs
}

# Get-GoldenSplitPytestArgs -- #5007 step 1 of 2 (task #5038). The golden
# Suite A runner (server\tts-sidecar\run-golden-tests.ps1, through
# Invoke-GoldenPytestSplit below) runs TWO pytest processes: the instruct
# golden in its own, every other golden test in the other. The reason: in
# a single process, as the runner did before #5007, the Whisper content
# check and the Kokoro goldens loaded before the instruct golden ran, and
# that slowed the instruct golden's measured throughput by 20 to 30% --
# enough to make a routine --bless refuse on tolerances.rtf_max (see
# #5007's measurements table). This helper builds the two processes' argv
# from the base argv of Get-GoldenBlessPytestArgs, so no argv-building
# logic is duplicated, and it is unit-testable here the same way
# Get-GoldenBlessPytestArgs is.
#
# Shapes this must get right:
#   1. Both halves are built BY Get-GoldenBlessPytestArgs itself, so every
#      base token, the bare-bless guard and any caller filter reach each
#      half exactly as that function emits them. The split is
#      done by TEST PATH ONLY, never by rewriting a -k: Rest is the base
#      argv plus `--ignore=<instruct file>` (pytest skips collecting that
#      file), Instruct is the base argv with its FIRST element (the
#      tests dir) replaced by the instruct file, so that process collects
#      only it. A caller's -k -- separate token or attached -kEXPR --
#      therefore arrives in BOTH halves exactly once and untouched (the
#      LAST -k still wins inside each process).
#   2. pytest exits 5 when it collects NO tests, so a caller -k that
#      matches only one side makes a 5 an expected outcome for the other
#      half; that is Merge-GoldenPytestExitCodes' concern, not this
#      function's -- the split never special-cases it.

function Get-GoldenSplitPytestArgs {
    param(
        [Parameter(Mandatory)][string]$TestsDir,
        [Parameter(Mandatory)][AllowEmptyCollection()][string[]]$CallerArgs,
        [AllowNull()][string]$GoldenBlessEnvValue
    )

    $baseArgs = @(Get-GoldenBlessPytestArgs -TestsDir $TestsDir -CallerArgs $CallerArgs -GoldenBlessEnvValue $GoldenBlessEnvValue)

    $instructFile = Join-Path $TestsDir 'test_instruct_golden.py'

    $restArgs = @($baseArgs) + @("--ignore=$instructFile")

    $instructArgs = @($instructFile) + @($baseArgs | Select-Object -Skip 1)

    return [pscustomobject]@{
        Rest     = $restArgs
        Instruct = $instructArgs
    }
}

# Merge-GoldenPytestExitCodes -- #5007 step 1 of 2 (task #5038). The
# instruct golden runs in its own pytest process, so the runner holds TWO
# exit codes and needs one code for the run. pytest exits
# 5 when it collects no tests, so a caller -k that matches only one side
# (`-k kokoro` selects nothing in the instruct-only process, `-k
# instruct` selects nothing in the rest process) makes a 5 a benign,
# expected outcome for the unmatched half. Merge policy:
#   - 5 from BOTH halves -> 5 -- the "nothing matched anywhere" signal
#     the runner gave before #5007, which must survive the split;
#   - 5 from exactly one half -> the OTHER half's code (the 5 selected
#     nothing, so the other half speaks for the run);
#   - otherwise the first nonzero of Rest, then Instruct; else 0 -- the
#     ordinary merge: successes stay 0, a real failure reports whichever
#     half failed, and a double failure prefers the rest process's code.

function Merge-GoldenPytestExitCodes {
    param(
        [Parameter(Mandatory)][int]$RestCode,
        [Parameter(Mandatory)][int]$InstructCode
    )

    if ($RestCode -eq 5 -and $InstructCode -eq 5) {
        return 5
    }
    if ($RestCode -eq 5) {
        return $InstructCode
    }
    if ($InstructCode -eq 5) {
        return $RestCode
    }
    if ($RestCode -ne 0) {
        return $RestCode
    }
    if ($InstructCode -ne 0) {
        return $InstructCode
    }
    return 0
}

# Invoke-GoldenPytestSplit -- #5007 step 2 of 2 (task #5039). Runs the two
# processes Get-GoldenSplitPytestArgs describes, Rest first and then the
# instruct golden alone, and returns the one merged exit code. The second
# process always runs, even when the first fails, so one run reports every
# golden. pytest's output goes to the host (Out-Host): left on the pipeline
# it would become part of this function's return value.

function Invoke-GoldenPytestSplit {
    param(
        [Parameter(Mandatory)][string]$Python,
        [Parameter(Mandatory)][string]$TestsDir,
        [Parameter(Mandatory)][AllowEmptyCollection()][string[]]$CallerArgs,
        [AllowNull()][string]$GoldenBlessEnvValue
    )

    $split = Get-GoldenSplitPytestArgs -TestsDir $TestsDir -CallerArgs $CallerArgs -GoldenBlessEnvValue $GoldenBlessEnvValue
    $restArgs = $split.Rest
    $instructArgs = $split.Instruct

    & $Python -m pytest @restArgs | Out-Host
    $restCode = $LASTEXITCODE

    & $Python -m pytest @instructArgs | Out-Host
    $instructCode = $LASTEXITCODE

    return Merge-GoldenPytestExitCodes -RestCode $restCode -InstructCode $instructCode
}

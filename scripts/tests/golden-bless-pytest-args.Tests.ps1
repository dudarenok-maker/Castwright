#requires -Version 5.1
# Pester 5.x regression for Get-GoldenBlessPytestArgs (scripts\lib\golden-bless-pytest-args.ps1),
# extracted from server\tts-sidecar\run-golden-tests.ps1's bare-bless guard
# (#1994 review). run-golden-tests.Tests.ps1 exercises the real script end to
# end but its stub-module harness deliberately stops at the earlier
# "no golden weights found" SKIP -- it never has real weights on hand to
# reach the pytest-invocation code this file's logic controls. This tests
# the extracted, pure logic directly instead.
#
# Three real bugs review found across two naive versions, all regression-
# tested here:
#   - GOLDEN_BLESS='0' is PowerShell-truthy but must NOT be treated as
#     "blessing" (Python's own predicate is `in ("1", "true", "TRUE")`) --
#     a plain truthiness check would wrongly deselect Qwen duration from an
#     ordinary, non-bless assertion run.
#   - GOLDEN_BLESS='True' (PowerShell's own `[string]$true` cast) must NOT
#     match either -- `-in` is case-INsensitive by default, so a naive
#     `-in @('1','true','TRUE')` matches "True" even though Python's exact
#     tuple-membership test does not. Needs `-cin`.
#   - a caller's attached `-kEXPR` (pytest's short-option form) must be
#     recognised as "the caller already supplied a -k filter" the same as
#     a separate `-k EXPR` token -- otherwise a deliberate
#     `-kqwen_duration` bless gets a second, LAST-WINS `-k 'not
#     qwen_duration'` appended after it, silently re-blessing
#     Kokoro/instruct instead of the Qwen duration baseline the caller
#     asked for.
#
# Assertions check the FULL returned argv array (equality), not just
# `-Contain` on individual tokens -- a `-Contain`-only suite stays green
# even if `-m`/`golden`/`--tb=short`/`-rs`/$TestsDir get silently dropped
# from the pytest invocation, since none of those tokens is what any single
# `-Contain` check happens to look for. Confirmed by review: that shape
# passed 7/7 while missing four of the function's nine base tokens.
#
# ASCII-only by design (see CLAUDE.md / feedback_powershell_ascii_only).

BeforeAll {
    $repoRoot = Resolve-Path (Join-Path $PSScriptRoot '..\..')
    . (Join-Path $repoRoot 'scripts\lib\golden-bless-pytest-args.ps1')
}

Describe 'Get-GoldenBlessPytestArgs' {
    It 'builds the exact base argv for an ordinary (non-bless) run with no caller args' {
        $result = Get-GoldenBlessPytestArgs -TestsDir 'tests\golden' -CallerArgs @() -GoldenBlessEnvValue $null
        ($result -join '|') | Should -Be ((@('tests\golden', '-m', 'golden', '--tb=short', '-q', '-rs')) -join '|')
    }

    It 'appends "not qwen_duration" for a bare bless with no caller -k, base argv intact' {
        $result = Get-GoldenBlessPytestArgs -TestsDir 'tests\golden' -CallerArgs @() -GoldenBlessEnvValue '1'
        ($result -join '|') | Should -Be ((@('tests\golden', '-m', 'golden', '--tb=short', '-q', '-rs', '-k', 'not qwen_duration')) -join '|')
    }

    It 'accepts GOLDEN_BLESS=true and =TRUE the same as =1 (matches the Python predicate)' {
        foreach ($v in @('true', 'TRUE')) {
            $result = Get-GoldenBlessPytestArgs -TestsDir 'tests\golden' -CallerArgs @() -GoldenBlessEnvValue $v
            ($result -join '|') | Should -Be ((@('tests\golden', '-m', 'golden', '--tb=short', '-q', '-rs', '-k', 'not qwen_duration')) -join '|')
        }
    }

    It 'does NOT treat GOLDEN_BLESS=0 as blessing (PowerShell-truthy, Python-false)' {
        # Regression for the first version's bug: a plain `$env:GOLDEN_BLESS -and ...`
        # treats the non-empty string '0' as true, wrongly deselecting Qwen
        # duration from what Python's own predicate treats as a normal,
        # non-bless assertion run.
        $result = Get-GoldenBlessPytestArgs -TestsDir 'tests\golden' -CallerArgs @() -GoldenBlessEnvValue '0'
        ($result -join '|') | Should -Be ((@('tests\golden', '-m', 'golden', '--tb=short', '-q', '-rs')) -join '|')
    }

    It 'does NOT treat GOLDEN_BLESS=True (capital-T only) as blessing (case-sensitive match)' {
        # Regression for the second version's bug: PowerShell's `-in` is
        # case-INsensitive by default, so a naive `-in @('1','true','TRUE')`
        # matches "True" -- a spelling Python's exact-membership predicate
        # does not treat as set. Needs `-cin`.
        $result = Get-GoldenBlessPytestArgs -TestsDir 'tests\golden' -CallerArgs @() -GoldenBlessEnvValue 'True'
        ($result -join '|') | Should -Be ((@('tests\golden', '-m', 'golden', '--tb=short', '-q', '-rs')) -join '|')
    }

    It 'does not double-apply when the caller already passed a separate -k token' {
        $result = Get-GoldenBlessPytestArgs -TestsDir 'tests\golden' -CallerArgs @('-k', 'qwen_duration') -GoldenBlessEnvValue '1'
        ($result -join '|') | Should -Be ((@('tests\golden', '-m', 'golden', '--tb=short', '-q', '-rs', '-k', 'qwen_duration')) -join '|')
    }

    It 'does not double-apply when the caller passed pytest''s attached -kEXPR form' {
        # Regression for the first version's bug: `-contains '-k'` only
        # matches a SEPARATE '-k' token, missing the attached short-option
        # form pytest also accepts. Verified against a real pytest: the
        # LAST -k on the command line wins, so appending a second one after
        # a caller's `-kqwen_duration` would silently re-bless
        # Kokoro/instruct instead of Qwen duration -- the opposite of what
        # was asked for.
        $result = Get-GoldenBlessPytestArgs -TestsDir 'tests\golden' -CallerArgs @('-kqwen_duration') -GoldenBlessEnvValue '1'
        ($result -join '|') | Should -Be ((@('tests\golden', '-m', 'golden', '--tb=short', '-q', '-rs', '-kqwen_duration')) -join '|')
    }

    It 'still runs an --engine=qwen-shaped -k EXPR bless without the exclusion filter' {
        $result = Get-GoldenBlessPytestArgs -TestsDir 'tests\golden' -CallerArgs @('-k', 'qwen') -GoldenBlessEnvValue '1'
        ($result -join '|') | Should -Be ((@('tests\golden', '-m', 'golden', '--tb=short', '-q', '-rs', '-k', 'qwen')) -join '|')
    }
}

# Get-GoldenSplitPytestArgs -- #5007 step 1 of 2 (task #5038). The instruct
# golden runs in its own pytest process: in a single process, as the runner
# did before #5007, the Whisper content check and the Kokoro goldens loaded
# first and slowed the instruct golden's measured throughput by 20 to 30%,
# enough to refuse a routine --bless on tolerances.rtf_max (#5007
# measurements table). These cases pin the split EXACTLY, the same
# full-argv way as above: the split is by TEST PATH ONLY -- Rest is the
# base argv plus `--ignore=<TestsDir>\test_instruct_golden.py` at the end,
# Instruct is the base argv with element 0 (the tests dir) replaced by the
# instruct golden's file -- and any caller -k, separate `-k EXPR` or
# attached `-kEXPR`, is carried into BOTH halves exactly once, never
# rewritten or combined, because both halves are built by
# Get-GoldenBlessPytestArgs itself.

Describe 'Get-GoldenSplitPytestArgs' {
    BeforeAll {
        # Join-Path, not a literal: CI also runs this file under pwsh on Linux,
        # where the separator differs. On Windows it is the backslash form.
        $instructFile = Join-Path 'tests\golden' 'test_instruct_golden.py'
    }

    It 'splits a plain (non-bless, no caller args) run by path only, base argv intact' {
        $result = Get-GoldenSplitPytestArgs -TestsDir 'tests\golden' -CallerArgs @() -GoldenBlessEnvValue $null
        ($result.Rest -join '|') | Should -Be ((@('tests\golden', '-m', 'golden', '--tb=short', '-q', '-rs', "--ignore=$instructFile")) -join '|')
        ($result.Instruct -join '|') | Should -Be ((@($instructFile, '-m', 'golden', '--tb=short', '-q', '-rs')) -join '|')
    }

    It 'keeps the bare-bless qwen_duration guard in BOTH halves, --ignore appended after it' {
        $result = Get-GoldenSplitPytestArgs -TestsDir 'tests\golden' -CallerArgs @() -GoldenBlessEnvValue '1'
        ($result.Rest -join '|') | Should -Be ((@('tests\golden', '-m', 'golden', '--tb=short', '-q', '-rs', '-k', 'not qwen_duration', "--ignore=$instructFile")) -join '|')
        ($result.Instruct -join '|') | Should -Be ((@($instructFile, '-m', 'golden', '--tb=short', '-q', '-rs', '-k', 'not qwen_duration')) -join '|')
    }

    It 'carries a separate -k EXPR into BOTH halves once, untouched and uncombined' {
        $result = Get-GoldenSplitPytestArgs -TestsDir 'tests\golden' -CallerArgs @('-k', 'kokoro') -GoldenBlessEnvValue '1'
        ($result.Rest -join '|') | Should -Be ((@('tests\golden', '-m', 'golden', '--tb=short', '-q', '-rs', '-k', 'kokoro', "--ignore=$instructFile")) -join '|')
        ($result.Instruct -join '|') | Should -Be ((@($instructFile, '-m', 'golden', '--tb=short', '-q', '-rs', '-k', 'kokoro')) -join '|')
    }

    It 'carries pytest''s attached -kkokoro short-option form into BOTH halves once' {
        $result = Get-GoldenSplitPytestArgs -TestsDir 'tests\golden' -CallerArgs @('-kkokoro') -GoldenBlessEnvValue '1'
        ($result.Rest -join '|') | Should -Be ((@('tests\golden', '-m', 'golden', '--tb=short', '-q', '-rs', '-kkokoro', "--ignore=$instructFile")) -join '|')
        ($result.Instruct -join '|') | Should -Be ((@($instructFile, '-m', 'golden', '--tb=short', '-q', '-rs', '-kkokoro')) -join '|')
    }
}

# Merge-GoldenPytestExitCodes -- #5007 step 1 of 2 (#5038). pytest exits 5
# when it collects no tests; with the instruct golden split off, a caller
# -k that matches only one side makes a 5 the EXPECTED outcome for the
# unmatched half, so a single 5 must not fail the run. The nine accepted
# (RestCode, InstructCode) -> result pairs from the task:
#   (0,0)->0  (1,0)->1  (0,1)->1  (2,1)->2
#   (5,0)->0  (0,5)->0  (5,1)->1  (1,5)->1  (5,5)->5

Describe 'Merge-GoldenPytestExitCodes' {
    It 'keeps a 5 from BOTH halves as today''s nothing-matched-anywhere signal' {
        Merge-GoldenPytestExitCodes -RestCode 5 -InstructCode 5 | Should -Be 5
    }

    It 'treats a single half''s no-collection 5 as benign and returns the other half''s code' {
        Merge-GoldenPytestExitCodes -RestCode 5 -InstructCode 0 | Should -Be 0 -Because 'RestCode=5 InstructCode=0 -> the instruct half (0) speaks for the run'
        Merge-GoldenPytestExitCodes -RestCode 0 -InstructCode 5 | Should -Be 0 -Because 'RestCode=0 InstructCode=5 -> the rest half (0) speaks for the run'
        Merge-GoldenPytestExitCodes -RestCode 5 -InstructCode 1 | Should -Be 1 -Because 'RestCode=5 InstructCode=1 -> the instruct half fails the run'
        Merge-GoldenPytestExitCodes -RestCode 1 -InstructCode 5 | Should -Be 1 -Because 'RestCode=1 InstructCode=5 -> the rest half fails the run'
    }

    It 'otherwise returns the first nonzero of Rest, then Instruct, else 0' {
        Merge-GoldenPytestExitCodes -RestCode 0 -InstructCode 0 | Should -Be 0
        Merge-GoldenPytestExitCodes -RestCode 1 -InstructCode 0 | Should -Be 1
        Merge-GoldenPytestExitCodes -RestCode 0 -InstructCode 1 | Should -Be 1
        Merge-GoldenPytestExitCodes -RestCode 2 -InstructCode 1 | Should -Be 2
    }
}

# Invoke-GoldenPytestSplit -- #5007 step 2 of 2 (#5039). The runner's two
# pytest processes. The stub standing in for python is a .ps1 (not a .cmd)
# because CI also runs this file under pwsh on Linux: `& <stub>` appends its
# arguments to a log, one line per invocation, and exits with the code
# listed for that invocation. It also writes to stdout, as pytest does, so
# the cases fail if that output ever leaks into the returned exit code.

Describe 'Invoke-GoldenPytestSplit' {
    BeforeAll {
        $testsDir = Join-Path 'tests' 'golden'
        $instructFile = Join-Path $testsDir 'test_instruct_golden.py'
        $log = Join-Path $TestDrive 'invocations.log'
        $codes = Join-Path $TestDrive 'codes.txt'
        $stub = Join-Path $TestDrive 'python-stub.ps1'
        Set-Content -Path $stub -Value @'
$log = Join-Path $PSScriptRoot 'invocations.log'
Add-Content -Path $log -Value ($args -join '|')
$n = @(Get-Content -Path $log).Count
$codes = @(Get-Content -Path (Join-Path $PSScriptRoot 'codes.txt'))
Write-Output "stub pytest output $n"
exit ([int]$codes[$n - 1])
'@

        function Invoke-SplitWithStub {
            param([int]$FirstCode, [int]$SecondCode)
            Remove-Item -Path $log -ErrorAction SilentlyContinue
            Set-Content -Path $codes -Value @($FirstCode, $SecondCode)
            Invoke-GoldenPytestSplit -Python $stub -TestsDir $testsDir -CallerArgs @('-k', 'kokoro') -GoldenBlessEnvValue $null
        }
    }

    It 'invokes python exactly twice, the Rest argv first and then the Instruct argv, each after -m pytest' {
        Invoke-SplitWithStub -FirstCode 0 -SecondCode 0 | Out-Null
        $lines = @(Get-Content -Path $log)
        $lines.Count | Should -Be 2
        $lines[0] | Should -Be ((@('-m', 'pytest', $testsDir, '-m', 'golden', '--tb=short', '-q', '-rs', '-k', 'kokoro', "--ignore=$instructFile")) -join '|')
        $lines[1] | Should -Be ((@('-m', 'pytest', $instructFile, '-m', 'golden', '--tb=short', '-q', '-rs', '-k', 'kokoro')) -join '|')
    }

    It 'still runs the second process when the first exits 1' {
        Invoke-SplitWithStub -FirstCode 1 -SecondCode 0 | Out-Null
        @(Get-Content -Path $log).Count | Should -Be 2
    }

    It 'returns only the merged exit code for (<First>,<Second>) -> <Expected>' -ForEach @(
        @{ First = 0; Second = 0; Expected = 0 }
        @{ First = 1; Second = 0; Expected = 1 }
        @{ First = 0; Second = 1; Expected = 1 }
        @{ First = 5; Second = 0; Expected = 0 }
        @{ First = 5; Second = 5; Expected = 5 }
    ) {
        $result = @(Invoke-SplitWithStub -FirstCode $First -SecondCode $Second)
        $result.Count | Should -Be 1
        $result[0] | Should -Be $Expected
    }
}

# run-golden-tests.ps1 must reach the split (#5007 review). Every case above
# tests the lib directly, and run-golden-tests.Tests.ps1 stops at the weights
# gate, so nothing else notices if the runner goes back to one pytest process.
# A source pin: the runner calls Invoke-GoldenPytestSplit, and the only
# `-m pytest` in it is the `--version` probe -- a second one is a direct
# pytest launch bypassing the split.

Describe 'run-golden-tests.ps1 uses the split' {
    BeforeAll {
        $runnerPath = Join-Path (Join-Path (Join-Path $repoRoot 'server') 'tts-sidecar') 'run-golden-tests.ps1'
        # Drop comment lines so prose mentioning pytest cannot satisfy or trip the pins.
        $runnerCode = @(Get-Content -Path $runnerPath | Where-Object { $_ -notmatch '^\s*#' })
    }

    It 'calls Invoke-GoldenPytestSplit' {
        @($runnerCode | Where-Object { $_ -match 'Invoke-GoldenPytestSplit\s+-Python' }).Count | Should -Be 1
    }

    It 'has no direct pytest launch other than the --version probe' {
        $direct = @($runnerCode | Where-Object { $_ -match '-m\s+pytest\b' -and $_ -notmatch '-m\s+pytest\s+--version' })
        $direct.Count | Should -Be 0 -Because ("direct pytest launch(es): " + ($direct -join ' // '))
    }
}

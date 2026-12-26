#requires -Version 5.1
# Pester 5.x regression for run-golden-tests.ps1's Qwen-probe stderr fix (#1892).
#
# server\tts-sidecar\run-golden-tests.ps1's Qwen-weights probe crashed the
# whole gate on any box without `sox` on PATH: `import qwen_tts` pulls in
# torchaudio, which writes a warning line to stderr when it can't find sox.
# Under Windows PowerShell 5.1's `$ErrorActionPreference = 'Stop'` (set at
# the top of that script), redirecting a NATIVE command's stderr (even to
# $null via `*>`) wraps each stderr line in a terminating ErrorRecord — so
# the probe died even though the underlying process exited 0. The fix
# (run-golden-tests.ps1:73-76) locally relaxes $ErrorActionPreference to
# 'Continue' around just that one native call.
#
# This test invokes the REAL run-golden-tests.ps1 (not a reimplementation of
# the mechanism) as a genuine child process, the same way
# scripts/run-powershell.mjs does. It doesn't need a real qwen_tts/torch
# install, a real GPU, or a genuinely sox-less PATH: `fixtures/
# run-golden-tests-stub-modules/` shadows `qwen_tts`/`torch`/`TTS` onto
# sys.path via PYTHONPATH, ahead of the real sidecar venv's site-packages —
# `qwen_tts.py` reproduces the one side effect that matters (a native
# stderr write on import), `torch.py` deterministically reports no CUDA, and
# `TTS.py` deterministically reports "not present" (see that file's own
# comment for why it's a silent exit rather than a raised ImportError). With
# `KOKORO_MODEL_PATH`/`KOKORO_VOICES_PATH` also pointed at paths that don't
# exist, the real script is forced down its actual Qwen-probe code path
# regardless of what happens to be installed on the box running this test,
# then lands cleanly on its "no golden weights found" SKIP banner — so this
# test never launches a real (heavy, GPU-dependent) golden pytest run.
#
# Needs only the sidecar venv to be bootstrapped (server\tts-sidecar\.venv,
# same prerequisite `npm run test:sidecar` already has) — SKIPs with the same
# banner convention when it isn't, rather than failing a fresh clone.
#
# Verified by hand against this exact fixture set (see the gate1 fix report
# for the transcript): reverting run-golden-tests.ps1:73-76 (dropping the
# $ErrorActionPreference='Continue' wrap) makes this test's real-script
# invocation exit 1 with a NativeCommandError naming the stub's stderr line,
# instead of the fixed script's clean exit 0.
#
# ASCII-only by design (see CLAUDE.md / feedback_powershell_ascii_only).

BeforeAll {
    $repoRoot = Resolve-Path (Join-Path $PSScriptRoot '..\..')
    $script:realScript = Join-Path $repoRoot 'server\tts-sidecar\run-golden-tests.ps1'
    $script:venvPython = Join-Path $repoRoot 'server\tts-sidecar\.venv\Scripts\python.exe'
    $script:stubModulesDir = Join-Path $PSScriptRoot 'fixtures\run-golden-tests-stub-modules'
    $script:noisyCoquiDir = Join-Path $PSScriptRoot 'fixtures\run-golden-tests-stub-modules-coqui-noisy'
    $script:coquiFoundDir = Join-Path $PSScriptRoot 'fixtures\run-golden-tests-stub-modules-coqui-found'
    $script:sidecarDir = Split-Path -Parent $script:realScript
    $script:venvAvailable = Test-Path $script:venvPython

    # Runs the REAL script as a child process with `$PythonPath` on PYTHONPATH
    # and Kokoro pointed at paths that do not exist, so it is forced down its
    # actual probe chain regardless of what the host box has installed.
    # Returns the exit code plus the merged output. Defined HERE rather than at
    # file scope: Pester 5 runs `It` bodies in their own scope and only sees
    # helpers defined inside `BeforeAll`.
    function Invoke-RealGoldenScript {
        param([string]$PythonPath)

        $prevPythonPath = $env:PYTHONPATH
        $prevKokoroModel = $env:KOKORO_MODEL_PATH
        $prevKokoroVoices = $env:KOKORO_VOICES_PATH
        try {
            $env:PYTHONPATH = $PythonPath
            $env:KOKORO_MODEL_PATH = 'C:\does-not-exist\run-golden-tests-1892-test\kokoro.onnx'
            $env:KOKORO_VOICES_PATH = 'C:\does-not-exist\run-golden-tests-1892-test\voices.bin'

            $output = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $script:realScript 2>&1
            $exitCode = $LASTEXITCODE
        } finally {
            $env:PYTHONPATH = $prevPythonPath
            $env:KOKORO_MODEL_PATH = $prevKokoroModel
            $env:KOKORO_VOICES_PATH = $prevKokoroVoices
        }
        return [pscustomobject]@{ ExitCode = $exitCode; Output = ($output -join "`n") }
    }
}

Describe 'run-golden-tests.ps1 Qwen-probe stderr handling (#1892)' {
    It 'invokes the REAL script and exits 0 (not a NativeCommandError) through the actual Qwen-probe line' {
        if (-not $script:venvAvailable) {
            Set-ItResult -Skipped -Because "sidecar venv not bootstrapped at $script:venvPython -- bootstrap it (see npm run test:sidecar's own SKIP banner) to exercise this regression for real."
            return
        }

        $result = Invoke-RealGoldenScript -PythonPath $script:stubModulesDir

        # Pre-fix, this is exit 1 with a NativeCommandError naming the stub's
        # stderr line (the same shape the fix's own doc comment describes).
        # Post-fix, the script reaches its own "no golden weights found" SKIP
        # banner cleanly.
        $result.ExitCode | Should -Be 0
        $result.Output | Should -Match 'no golden weights found'
    }
}

Describe 'run-golden-tests.ps1 Coqui-probe stderr handling' {
    # The second instance of the #1892 bug class, in the same script. The
    # Coqui-presence probe (`import TTS`) had the identical shape as the Qwen
    # one -- a native call with its stderr redirected, under the script-wide
    # $ErrorActionPreference = 'Stop' -- but not the identical guard. A real
    # `import TTS` writes to stderr on plenty of boxes (torch/transformers
    # deprecation notices, CUDA notices), and each such line becomes a
    # terminating NativeCommandError in PowerShell 5.1 even when python exits
    # cleanly.
    #
    # This was reachable, not theoretical: the probe only runs when neither
    # Kokoro weights nor an importable qwen_tts+CUDA are present -- i.e. a
    # Coqui-only box, exactly the box the probe was added for.
    #
    # PYTHONPATH puts the noisy TTS stub AHEAD of the #1892 fixture dir, so
    # qwen_tts/torch still come from there (the Qwen probe stays exercised and
    # guarded) and only `import TTS` is overridden with a stderr-writing
    # version. The two stubs write different text, so a failure names which
    # probe lost its guard.
    It 'invokes the REAL script and exits 0 when the Coqui probe writes to stderr' {
        if (-not $script:venvAvailable) {
            Set-ItResult -Skipped -Because "sidecar venv not bootstrapped at $script:venvPython -- bootstrap it (see npm run test:sidecar's own SKIP banner) to exercise this regression for real."
            return
        }

        $pythonPath = "$script:noisyCoquiDir;$script:stubModulesDir"
        $result = Invoke-RealGoldenScript -PythonPath $pythonPath

        # Pre-fix: exit 1, and the output carries a NativeCommandError quoting
        # the stub's deprecation line. Post-fix: the probe reads $LASTEXITCODE,
        # resolves "Coqui not present", and the script lands on its own SKIP.
        $result.ExitCode | Should -Be 0
        $result.Output | Should -Match 'no golden weights found'
        $result.Output | Should -Not -Match 'NativeCommandError'
    }
}

Describe 'run-golden-tests.ps1 Coqui probe on Transformers 5 (#1228)' {
    # coqui-tts 0.27.5 imports a function Transformers 5 removed, so a bare
    # `import TTS` reports Coqui as absent. The probe has to put the stand-in
    # from coqui_compat in place first. Once it finds Coqui the script runs
    # pytest for real, so the fixture folder shadows pytest with a stub.
    It 'Coqui found: puts the stand-in in place, so the script goes on to pytest' {
        if (-not $script:venvAvailable) {
            Set-ItResult -Skipped -Because "sidecar venv not bootstrapped at $script:venvPython -- bootstrap it (see npm run test:sidecar's own SKIP banner) to exercise this case for real."
            return
        }

        $pythonPath = "$script:coquiFoundDir;$script:stubModulesDir"

        # Never start the real script unless `pytest` resolves to the stub from
        # the directory the script runs it in: the real one would run the golden
        # suite with real models.
        $prevPythonPath = $env:PYTHONPATH
        Push-Location $script:sidecarDir
        try {
            $env:PYTHONPATH = $pythonPath
            $pytestFile = & $script:venvPython -c 'import pytest; print(pytest.__file__)'
        } finally {
            $env:PYTHONPATH = $prevPythonPath
            Pop-Location
        }
        $pytestFile | Should -Be (Join-Path $script:coquiFoundDir 'pytest.py')

        # From the tests folder, so coqui_compat is importable only because the
        # probe adds the sidecar folder to sys.path itself.
        Push-Location $PSScriptRoot
        try {
            $result = Invoke-RealGoldenScript -PythonPath $pythonPath
        } finally {
            Pop-Location
        }

        $result.ExitCode | Should -Be 0
        $result.Output | Should -Match 'STUB-PYTEST-RAN'
        $result.Output | Should -Not -Match 'no golden weights found'
    }
}

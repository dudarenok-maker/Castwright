#requires -Version 5.1
# Pester 5.x tests for scripts\lib\cast-reconcile.psm1. Invoke via
# scripts\tests\run.ps1 or `npm run test:scripts`.

BeforeAll {
    $modulePath = Join-Path $PSScriptRoot "..\lib\cast-reconcile.psm1"
    Import-Module $modulePath -Force
}

Describe 'Get-CastReconciliationSummary' {
    BeforeEach {
        $script:tempDir = Join-Path ([System.IO.Path]::GetTempPath()) "castreconcile-$([Guid]::NewGuid())"
        $script:audiobookDir = Join-Path $script:tempDir '.audiobook'
        New-Item -ItemType Directory -Path $script:audiobookDir -Force | Out-Null
    }
    AfterEach {
        if (Test-Path $script:tempDir) {
            Remove-Item $script:tempDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    }

    It 'returns null fields and zero counts when no .audiobook files exist' {
        $summary = Get-CastReconciliationSummary -BookDir $script:tempDir
        $summary.BookId | Should -BeNullOrEmpty
        $summary.CastCharacterCount | Should -Be 0
        $summary.EditsSentenceCount | Should -Be 0
        $summary.OrphanCharacterIds.Count | Should -Be 0
    }

    It 'tallies cast.json characters and surfaces them as a sorted unique list' {
        $state = @{ bookId = 'b1'; manuscriptId = 'm1'; title = 'The Floodmark' } | ConvertTo-Json -Depth 5
        Set-Content -Path (Join-Path $script:audiobookDir 'state.json') -Value $state -Encoding utf8

        $cast = @{ characters = @(
            @{ id = 'narrator'; name = 'Narrator' },
            @{ id = 'wren';   name = 'Wren' },
            @{ id = 'marlow';    name = 'Marlow' }
        ) } | ConvertTo-Json -Depth 5
        Set-Content -Path (Join-Path $script:audiobookDir 'cast.json') -Value $cast -Encoding utf8

        $summary = Get-CastReconciliationSummary -BookDir $script:tempDir
        $summary.BookId | Should -Be 'b1'
        $summary.ManuscriptId | Should -Be 'm1'
        $summary.Title | Should -Be 'The Floodmark'
        $summary.CastCharacterCount | Should -Be 3
        $summary.CastCharacterIds | Should -Contain 'narrator'
        $summary.CastCharacterIds | Should -Contain 'wren'
        $summary.CastCharacterIds | Should -Contain 'marlow'
    }

    It 'identifies orphan characterIds -- sentences referencing ids absent from cast.json (The Floodmark regression)' {
        $state = @{ bookId = 'b1'; manuscriptId = 'm1'; title = 'The Floodmark' } | ConvertTo-Json -Depth 5
        Set-Content -Path (Join-Path $script:audiobookDir 'state.json') -Value $state -Encoding utf8

        # cast.json has only narrator -- the Floodmark-style corrupted state.
        $cast = @{ characters = @(@{ id = 'narrator'; name = 'Narrator' }) } | ConvertTo-Json -Depth 5
        Set-Content -Path (Join-Path $script:audiobookDir 'cast.json') -Value $cast -Encoding utf8

        # manuscript-edits.json references 4 distinct ids -- narrator (kept) plus
        # 3 orphans that A5's wipe must surface to the user.
        $edits = @{ sentences = @(
            @{ id = 1; chapterId = 1; characterId = 'narrator'; text = 'a' },
            @{ id = 2; chapterId = 1; characterId = 'marlow';    text = 'b' },
            @{ id = 3; chapterId = 2; characterId = 'oduvan';    text = 'c' },
            @{ id = 4; chapterId = 2; characterId = 'wren';   text = 'd' }
        ) } | ConvertTo-Json -Depth 5
        Set-Content -Path (Join-Path $script:audiobookDir 'manuscript-edits.json') -Value $edits -Encoding utf8

        $summary = Get-CastReconciliationSummary -BookDir $script:tempDir
        $summary.EditsSentenceCount | Should -Be 4
        @($summary.EditsCharacterIds).Count | Should -Be 4
        @($summary.OrphanCharacterIds).Count | Should -Be 3
        $summary.OrphanCharacterIds | Should -Contain 'marlow'
        $summary.OrphanCharacterIds | Should -Contain 'oduvan'
        $summary.OrphanCharacterIds | Should -Contain 'wren'
        $summary.OrphanCharacterIds | Should -Not -Contain 'narrator'
    }

    It 'tolerates malformed JSON without throwing -- leaves counts at zero' {
        Set-Content -Path (Join-Path $script:audiobookDir 'state.json') -Value 'this is not json' -Encoding utf8
        Set-Content -Path (Join-Path $script:audiobookDir 'cast.json')  -Value '{ broken'        -Encoding utf8

        $summary = Get-CastReconciliationSummary -BookDir $script:tempDir
        $summary.BookId | Should -BeNullOrEmpty
        $summary.CastCharacterCount | Should -Be 0
    }
}

Describe 'Invoke-CastReconciliation' {
    BeforeEach {
        $script:tempDir = Join-Path ([System.IO.Path]::GetTempPath()) "castreconcile-$([Guid]::NewGuid())"
        $script:audiobookDir = Join-Path $script:tempDir '.audiobook'
        $script:cacheRoot = Join-Path $script:tempDir 'cache'
        New-Item -ItemType Directory -Path $script:audiobookDir -Force | Out-Null
        New-Item -ItemType Directory -Path $script:cacheRoot    -Force | Out-Null
    }
    AfterEach {
        if (Test-Path $script:tempDir) {
            Remove-Item $script:tempDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    }

    It 'archives cast.json + manuscript-edits.json to .audiobook/.reconcile-backup-<ts>/ and removes the originals' {
        Set-Content -Path (Join-Path $script:audiobookDir 'state.json')             -Value '{}' -Encoding utf8
        Set-Content -Path (Join-Path $script:audiobookDir 'cast.json')              -Value '{"characters":[{"id":"narrator","name":"Narrator"}]}' -Encoding utf8
        Set-Content -Path (Join-Path $script:audiobookDir 'manuscript-edits.json')  -Value '{"sentences":[]}' -Encoding utf8

        $result = Invoke-CastReconciliation -BookDir $script:tempDir

        # Originals gone.
        Test-Path (Join-Path $script:audiobookDir 'cast.json')             | Should -BeFalse
        Test-Path (Join-Path $script:audiobookDir 'manuscript-edits.json') | Should -BeFalse
        # state.json preserved -- it carries the bookId + manuscriptId the
        # next analysis run needs.
        Test-Path (Join-Path $script:audiobookDir 'state.json')            | Should -BeTrue

        # Backup directory exists with the right naming + contents.
        Test-Path $result.BackupDir | Should -BeTrue
        (Split-Path -Leaf $result.BackupDir) | Should -Match '^\.reconcile-backup-\d{8}-\d{6}$'
        Test-Path (Join-Path $result.BackupDir 'cast.json')             | Should -BeTrue
        Test-Path (Join-Path $result.BackupDir 'manuscript-edits.json') | Should -BeTrue
        $result.MovedFiles | Should -Contain 'cast.json'
        $result.MovedFiles | Should -Contain 'manuscript-edits.json'
    }

    It 'archives the analysis-cache entry when ManuscriptId + CacheRoot are supplied' {
        Set-Content -Path (Join-Path $script:audiobookDir 'cast.json')             -Value '{"characters":[]}' -Encoding utf8
        $cachePath = Join-Path $script:cacheRoot 'mns_xyz.json'
        Set-Content -Path $cachePath -Value '{"stage1":{"characters":[]}}' -Encoding utf8

        $result = Invoke-CastReconciliation `
            -BookDir $script:tempDir `
            -ManuscriptId 'mns_xyz' `
            -CacheRoot $script:cacheRoot

        Test-Path $cachePath | Should -BeFalse
        Test-Path (Join-Path $result.BackupDir 'cache-mns_xyz.json') | Should -BeTrue
        $result.MovedFiles | Should -Contain 'cache/mns_xyz.json'
    }

    It 'is idempotent on missing files -- runs cleanly when cast.json + edits + cache are already absent' {
        # state.json exists, the other targets do not. The reconcile must
        # not throw; it produces an empty MovedFiles list.
        Set-Content -Path (Join-Path $script:audiobookDir 'state.json') -Value '{}' -Encoding utf8

        $result = Invoke-CastReconciliation -BookDir $script:tempDir
        @($result.MovedFiles).Count | Should -Be 0
        # Empty backup dir still got created -- caller can inspect it.
        Test-Path $result.BackupDir | Should -BeTrue
    }

    It 'throws when .audiobook/ does not exist (caller passed a non-book directory)' {
        $bogusDir = Join-Path ([System.IO.Path]::GetTempPath()) "castreconcile-bogus-$([Guid]::NewGuid())"
        New-Item -ItemType Directory -Path $bogusDir | Out-Null
        try {
            { Invoke-CastReconciliation -BookDir $bogusDir } | Should -Throw
        } finally {
            Remove-Item $bogusDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

# Resolve-WorkspaceDir delegates to scripts/lib/resolve-workspace.mjs (#2347, #5159):
# an explicit -Override or shell WORKSPACE_DIR > the saved folder (USER_SETTINGS_FILE,
# which server\.env may set, else ~/.castwright/user-settings.json, else the legacy
# server\user-settings.json) > WORKSPACE_DIR in server\.env > castwright-workspace.
Describe 'Resolve-WorkspaceDir' {
    BeforeEach {
        $script:root = Join-Path ([System.IO.Path]::GetTempPath()) "castws-$([Guid]::NewGuid())"
        $script:repo = Join-Path $script:root 'repo'
        $script:userHome = Join-Path $script:root 'home'
        $script:saved = Join-Path $script:root 'saved-lib'
        $script:fromEnv = Join-Path $script:root 'env-lib'
        foreach ($d in @('repo\server', 'repo\castwright-workspace', 'home\.castwright', 'saved-lib', 'env-lib', 'legacy-lib')) {
            New-Item -ItemType Directory -Path (Join-Path $script:root $d) -Force | Out-Null
        }
        $script:sharedFile = Join-Path $script:userHome '.castwright\user-settings.json'
        $script:legacyFile = Join-Path $script:repo 'server\user-settings.json'
    }
    AfterEach {
        if (Test-Path $script:root) { Remove-Item $script:root -Recurse -Force -ErrorAction SilentlyContinue }
    }
    function script:Set-Settings($path, $dir) {
        (@{ workspaceDirOverride = $dir } | ConvertTo-Json) | Set-Content -Path $path -Encoding UTF8
    }
    function script:Resolve-Under($extra = @{}) {
        $resolveArgs = @{ UserSettingsFile = ''; EnvWorkspaceDir = '' }
        foreach ($k in $extra.Keys) { $resolveArgs[$k] = $extra[$k] }
        Resolve-WorkspaceDir -RepoRoot $script:repo -HomeDir $script:userHome @resolveArgs
    }

    It 'prefers the shared ~/.castwright override over WORKSPACE_DIR' {
        Set-Settings $script:sharedFile $script:saved
        "WORKSPACE_DIR=$($script:fromEnv)" | Set-Content (Join-Path $script:repo 'server\.env')
        Resolve-Under | Should -Be (Resolve-Path $script:saved).Path
    }

    It 'honours a USER_SETTINGS_FILE override instead of the shared file' {
        $custom = Join-Path $script:root 'custom-settings.json'
        Set-Settings $custom $script:saved
        Set-Settings $script:sharedFile $script:fromEnv
        Resolve-Under @{ UserSettingsFile = $custom } | Should -Be (Resolve-Path $script:saved).Path
    }

    It 'prefers the shared file over the legacy file when both hold an override (migration leaves the legacy file in place)' {
        Set-Settings $script:sharedFile $script:saved
        Set-Settings $script:legacyFile (Join-Path $script:root 'legacy-lib')
        Resolve-Under | Should -Be (Resolve-Path $script:saved).Path
    }

    It 'lets a process WORKSPACE_DIR beat server\.env, as a shell export beats loadEnvFile' {
        "WORKSPACE_DIR=$($script:saved)" | Set-Content (Join-Path $script:repo 'server\.env')
        Resolve-Under @{ EnvWorkspaceDir = $script:fromEnv } | Should -Be (Resolve-Path $script:fromEnv).Path
    }

    It 'lets a shell WORKSPACE_DIR beat the saved folder: it is an explicit per-run choice (#5159)' {
        Set-Settings $script:sharedFile $script:saved
        Resolve-Under @{ EnvWorkspaceDir = $script:fromEnv } | Should -Be (Resolve-Path $script:fromEnv).Path
    }

    It 'does not treat a WORKSPACE_DIR that only comes from server\.env as explicit: the saved folder wins' {
        Set-Settings $script:sharedFile $script:saved
        "WORKSPACE_DIR=$($script:fromEnv)" | Set-Content (Join-Path $script:repo 'server\.env')
        Resolve-Under | Should -Be (Resolve-Path $script:saved).Path
    }

    It 'honours USER_SETTINGS_FILE set in server\.env (the per-worktree isolation the boot warning advises)' {
        $isolated = Join-Path $script:root 'isolated.json'
        Set-Settings $isolated $script:saved
        Set-Settings $script:sharedFile $script:fromEnv
        "USER_SETTINGS_FILE=$isolated" | Set-Content (Join-Path $script:repo 'server\.env')
        Resolve-Under | Should -Be (Resolve-Path $script:saved).Path
    }

    It 'treats a whitespace-only shell WORKSPACE_DIR as unset yet blocking server\.env, as the server does' {
        "WORKSPACE_DIR=$($script:fromEnv)" | Set-Content (Join-Path $script:repo 'server\.env')
        Resolve-Under @{ EnvWorkspaceDir = '   ' } | Should -Be (Resolve-Path (Join-Path $script:repo 'castwright-workspace')).Path
    }

    It 'reads a quoted server\.env value with an inline comment the way Node does' {
        $spaced = Join-Path $script:root 'env lib spaced'
        New-Item -ItemType Directory -Path $spaced -Force | Out-Null
        "WORKSPACE_DIR=`"$spaced`" # a note" | Set-Content (Join-Path $script:repo 'server\.env')
        Resolve-Under | Should -Be (Resolve-Path $spaced).Path
    }

    It 'falls back to the legacy server\user-settings.json when the shared file has no override' {
        Set-Settings $script:legacyFile (Join-Path $script:root 'legacy-lib')
        Resolve-Under | Should -Be (Resolve-Path (Join-Path $script:root 'legacy-lib')).Path
    }

    It 'ignores the legacy file when USER_SETTINGS_FILE is set' {
        $custom = Join-Path $script:root 'custom-settings.json'
        '{}' | Set-Content $custom
        Set-Settings $script:legacyFile (Join-Path $script:root 'legacy-lib')
        "WORKSPACE_DIR=$($script:fromEnv)" | Set-Content (Join-Path $script:repo 'server\.env')
        Resolve-Under @{ UserSettingsFile = $custom } | Should -Be (Resolve-Path $script:fromEnv).Path
    }

    It 'uses WORKSPACE_DIR from server\.env when nothing is saved' {
        "WORKSPACE_DIR=$($script:fromEnv)" | Set-Content (Join-Path $script:repo 'server\.env')
        Resolve-Under | Should -Be (Resolve-Path $script:fromEnv).Path
    }

    It 'defaults to castwright-workspace, not audiobook-workspace' {
        Resolve-Under | Should -Be (Resolve-Path (Join-Path $script:repo 'castwright-workspace')).Path
    }

    It 'lets an explicit -Override beat everything' {
        Set-Settings $script:sharedFile $script:saved
        Resolve-Under @{ Override = $script:fromEnv } | Should -Be (Resolve-Path $script:fromEnv).Path
    }
}

# Windows PowerShell 5.1 -- the engine `npm run reconcile-cast` runs -- decodes a
# BOM-less file as ANSI unless told otherwise, and Node writes user-settings.json
# and reads server\.env as BOM-less UTF-8. pwsh 7 (CI, and what test:scripts
# prefers) defaults to UTF-8, so only the static pin below can go red there; the
# behavioural case needs powershell.exe and so runs on a Windows box only.
Describe 'UTF-8 reads for non-ASCII workspace paths' {
    BeforeAll {
        $script:libDir = Join-Path $PSScriptRoot '..\lib'
        $script:scriptsDir = Join-Path $PSScriptRoot '..'
        # Built from code points so this file stays ASCII (ps-ascii-scan).
        $script:folderName = 'Audio' + [char]0x0410 + 'u' + [char]0x00FC
    }

    It 'passes -Encoding UTF8 to every Get-Content in the reconcile module and script' {
        foreach ($f in @('lib\cast-reconcile.psm1', 'reconcile-broken-cast.ps1')) {
            $lines = Get-Content (Join-Path $script:scriptsDir $f) | Where-Object { $_ -match '^\s*[^#\s].*\bGet-Content\b' }
            $lines | Should -Not -BeNullOrEmpty
            foreach ($line in $lines) { $line | Should -Match '-Encoding\s+UTF8' }
        }
    }

    It 'resolves a BOM-less UTF-8 saved folder with non-ASCII characters under Windows PowerShell 5.1' -Skip:(-not (Get-Command powershell.exe -ErrorAction SilentlyContinue)) {
        $root = Join-Path ([System.IO.Path]::GetTempPath()) "castws-utf8-$([Guid]::NewGuid())"
        try {
            $target = Join-Path $root $script:folderName
            New-Item -ItemType Directory -Path (Join-Path $root 'repo\server') -Force | Out-Null
            New-Item -ItemType Directory -Path $target -Force | Out-Null
            $settings = Join-Path $root 'settings.json'
            $json = (@{ workspaceDirOverride = $target } | ConvertTo-Json)
            [System.IO.File]::WriteAllText($settings, $json, (New-Object System.Text.UTF8Encoding($false)))
            $out = Join-Path $root 'out.txt'
            $child = Join-Path $root 'child.ps1'
            @'
param($Module, $Repo, $Settings, $Out)
Import-Module $Module -Force
# SetConsoleOutputCP changes the console this child shares with its Pester parent, so
# put back the code page found on entry whatever happens.
$orig = [Console]::OutputEncoding
try {
    # A normal console is not code page 65001; force the OEM one so the module's own
    # OutputEncoding line is what makes this pass, and record what it leaves behind.
    [Console]::OutputEncoding = [System.Text.Encoding]::GetEncoding(437)
    $r = Resolve-WorkspaceDir -RepoRoot $Repo -UserSettingsFile $Settings -HomeDir $Repo
    [System.IO.File]::WriteAllText($Out, $r, (New-Object System.Text.UTF8Encoding($false)))
    [System.IO.File]::WriteAllText($Out + '.cp', [string][Console]::OutputEncoding.CodePage)
} finally {
    [Console]::OutputEncoding = $orig
}
'@ | Set-Content -Path $child -Encoding ASCII
            & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $child (Join-Path $script:libDir 'cast-reconcile.psm1') (Join-Path $root 'repo') $settings $out
            $got = [System.IO.File]::ReadAllText($out, [System.Text.Encoding]::UTF8)
            $got | Should -Be (Resolve-Path -LiteralPath $target).Path
            [System.IO.File]::ReadAllText($out + '.cp') | Should -Be '437'
        } finally {
            Remove-Item $root -Recurse -Force -ErrorAction SilentlyContinue
        }
    }

    # Windows PowerShell 5.1 hands a native command's argument with a space to
    # CommandLineToArgvW quoting, where a trailing backslash escapes the closing quote.
    It 'accepts a -Override with a space and <n> trailing backslash(es) under Windows PowerShell 5.1' -ForEach @(@{ n = 1 }, @{ n = 2 }, @{ n = 3 }) -Skip:(-not (Get-Command powershell.exe -ErrorAction SilentlyContinue)) {
        $root = Join-Path ([System.IO.Path]::GetTempPath()) "castws-bs-$([Guid]::NewGuid())"
        try {
            $target = Join-Path $root 'my lib'
            New-Item -ItemType Directory -Path (Join-Path $root 'repo\server') -Force | Out-Null
            New-Item -ItemType Directory -Path $target -Force | Out-Null
            $overrideFile = Join-Path $root 'override.txt'
            [System.IO.File]::WriteAllText($overrideFile, ($target + ('\' * $n)), (New-Object System.Text.UTF8Encoding($false)))
            $out = Join-Path $root 'out.txt'
            $child = Join-Path $root 'child.ps1'
            @'
param($Module, $Repo, $OverrideFile, $Out)
Import-Module $Module -Force
$o = [System.IO.File]::ReadAllText($OverrideFile)
$r = Resolve-WorkspaceDir -RepoRoot $Repo -Override $o -HomeDir $Repo
[System.IO.File]::WriteAllText($Out, $r, (New-Object System.Text.UTF8Encoding($false)))
'@ | Set-Content -Path $child -Encoding ASCII
            & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $child (Join-Path $script:libDir 'cast-reconcile.psm1') (Join-Path $root 'repo') $overrideFile $out
            [System.IO.File]::ReadAllText($out, [System.Text.Encoding]::UTF8) | Should -Be (Resolve-Path -LiteralPath $target).Path
        } finally {
            Remove-Item $root -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

Describe 'reconcile-broken-cast.ps1 analysis cache (#6599)' {
    It 'archives the entry from <workspace>\.analysis-cache' {
        $root = Join-Path ([System.IO.Path]::GetTempPath()) "castws-cache-$([Guid]::NewGuid())"
        try {
            $audiobook = Join-Path $root 'books\A\S\T\.audiobook'
            $cache = Join-Path $root '.analysis-cache'
            New-Item -ItemType Directory -Path $audiobook, $cache -Force | Out-Null
            Set-Content -Path (Join-Path $audiobook 'state.json') -Value '{"bookId":"a__s__t","manuscriptId":"mns_ws"}' -Encoding utf8
            Set-Content -Path (Join-Path $cache 'mns_ws.json') -Value '{}' -Encoding utf8

            & (Join-Path $PSScriptRoot '..\reconcile-broken-cast.ps1') -BookId 'a__s__t' -WorkspaceDir $root -SkipConfirm | Out-Null

            Test-Path (Join-Path $cache 'mns_ws.json') | Should -BeFalse
            @(Get-ChildItem -Path $audiobook -Recurse -Force -Filter 'cache-mns_ws.json').Count | Should -Be 1
        } finally {
            Remove-Item $root -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

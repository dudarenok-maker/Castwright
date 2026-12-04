#requires -Version 5.1
# Pester 5.x tests for scripts\lib\vite-lock.psm1. Invoke via scripts\tests\run.ps1.

BeforeAll {
    $modulePath = Join-Path $PSScriptRoot "..\lib\vite-lock.psm1"
    Import-Module $modulePath -Force
}

Describe 'Clear-StaleViteLock' {
    BeforeEach {
        $script:root = Join-Path ([IO.Path]::GetTempPath()) ("vite-lock-" + [guid]::NewGuid().ToString('N'))
        $script:lockDir = Join-Path $script:root "node_modules\.vite\lock"
    }
    AfterEach {
        if (Test-Path $script:root) { Remove-Item $script:root -Recurse -Force }
    }

    It 'removes the lock files when the frontend port is free' {
        New-Item -ItemType Directory -Force -Path $script:lockDir | Out-Null
        Set-Content (Join-Path $script:lockDir "abc.json") '{"pid":4}'
        Set-Content (Join-Path $script:lockDir "def.json") '{"pid":8}'
        $n = Clear-StaleViteLock -RepoRoot $script:root -PortInUse $false
        $n | Should -Be 2
        @(Get-ChildItem $script:lockDir -Force).Count | Should -Be 0
    }

    It 'leaves the lock files alone when the frontend port is busy' {
        New-Item -ItemType Directory -Force -Path $script:lockDir | Out-Null
        Set-Content (Join-Path $script:lockDir "abc.json") '{"pid":4}'
        $n = Clear-StaleViteLock -RepoRoot $script:root -PortInUse $true
        $n | Should -Be 0
        Test-Path (Join-Path $script:lockDir "abc.json") | Should -BeTrue
    }

    It 'touches only the lock directory, not the rest of node_modules\.vite' {
        New-Item -ItemType Directory -Force -Path $script:lockDir | Out-Null
        Set-Content (Join-Path $script:lockDir "abc.json") '{}'
        $deps = Join-Path $script:root "node_modules\.vite\deps"
        New-Item -ItemType Directory -Force -Path $deps | Out-Null
        Set-Content (Join-Path $deps "x.js") 'x'
        Clear-StaleViteLock -RepoRoot $script:root -PortInUse $false | Out-Null
        Test-Path (Join-Path $deps "x.js") | Should -BeTrue
        Test-Path $script:lockDir | Should -BeTrue
    }

    It 'tolerates an absent lock directory' {
        { Clear-StaleViteLock -RepoRoot $script:root -PortInUse $false } | Should -Not -Throw
        Clear-StaleViteLock -RepoRoot $script:root -PortInUse $false | Should -Be 0
    }
}

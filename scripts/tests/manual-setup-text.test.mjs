// #6602 — what a user reads about setting the voice engine up by hand. A runtime
// pip-installed by hand has no stamp and no onnxruntime-gpu, so Kokoro ran on the
// CPU. These files are read as TEXT, so each is a test:hooks cache input
// (verify-cache.mjs) — a change to only one of them must run this.
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { venvMissingHint } from '../../server/tts-sidecar/scripts/venv-hint.mjs';
import { MANUAL_SETUP_FILES } from './manual-setup-files.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (path) => readFileSync(join(ROOT, path), 'utf8');

for (const path of MANUAL_SETUP_FILES) {
  test(`${path} sets the runtime up with bootstrap-venv.mjs, not a hand-made venv`, () => {
    const source = read(path);
    assert.match(source, /scripts[\\/]+bootstrap-venv\.mjs/);
    assert.match(source, /ACCELERATOR/);
    assert.doesNotMatch(source, /-m venv \.venv|requirements[\\/]+manual\.txt/);
  });
}

/* lspci is the only thing the script asks on Linux: without it, or under WSL, an
   NVIDIA card gets the CPU packages unless the user names it. */
for (const path of [
  'INSTALL.md',
  'docs/wiki/Installing-Castwright.md',
  'server/tts-sidecar/README.md',
  'server/tts-sidecar/start.sh',
  'scripts/run-sidecar-tests.mjs',
  'server/src/tts/venv-bootstrap.ts',
  'src/components/venv-bootstrap.tsx',
]) {
  test(`${path} says how to choose an NVIDIA card that lspci does not show`, () => {
    assert.match(read(path), /no `?lspci`?, or (on )?WSL[^\n]*[\s\S]{0,120}ACCELERATOR=nvidia/);
  });
}

test('the installer hint names ACCELERATOR=nvidia on Linux only', () => {
  assert.match(venvMissingHint({}, 'linux').join('\n'), /no lspci, or WSL.*ACCELERATOR=nvidia/);
  assert.doesNotMatch(venvMissingHint({}, 'darwin').join('\n'), /ACCELERATOR=nvidia/);
  assert.doesNotMatch(venvMissingHint({}, 'win32').join('\n'), /ACCELERATOR=nvidia/);
});

// Git Bash on Windows: a bare `bash` there can be WSL's.
const BASH = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash';
const skip = process.platform === 'win32' && !existsSync(BASH) ? 'no Git Bash' : false;

/** Run a copy of start.sh that has no .venv beside it. */
function runStartSh(venvDir) {
  const dir = mkdtempSync(join(tmpdir(), 'start-sh-'));
  try {
    copyFileSync(join(ROOT, 'server/tts-sidecar/start.sh'), join(dir, 'start.sh'));
    const env = { ...process.env };
    delete env.SIDECAR_VENV_DIR;
    if (venvDir) env.SIDECAR_VENV_DIR = venvDir;
    return spawnSync(BASH, [join(dir, 'start.sh').replaceAll('\\', '/')], {
      env,
      encoding: 'utf8',
      windowsHide: true,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

test('start.sh without a venv names the setup script', { skip }, () => {
  const run = runStartSh(null);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /bootstrap-venv\.mjs/);
  assert.doesNotMatch(run.stderr, /launcher/);
});

test('start.sh on a release install points at the in-app setup', { skip }, () => {
  const run = runStartSh('/nowhere/castwright/venv');
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Open Model Manager[\s\S]*Set up the voice engine runtime/);
  assert.doesNotMatch(run.stderr, /launcher/);
  assert.doesNotMatch(run.stderr, /bootstrap-venv/);
});

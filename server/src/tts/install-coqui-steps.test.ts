/* Regression coverage for the ordered pip-install steps install-coqui.mjs runs
   before the XTTS prefetch. The bug (side / #1586): coqui-tts 0.27.5 raises
   ImportError at package import on torch>=2.9 when torchcodec is absent (it
   presence-checks it via find_spec), so the opt-in installer MUST install
   torchcodec — after coqui-tts, before the `from TTS.api import TTS` prefetch —
   or `import TTS` fails on the torch 2.11 CVE-pinned venv and Coqui can't load.

   This asserts the pure step-plan directly (no venv, no network). The step-plan
   feeds main()'s loop, which runs each pip step before the prefetch, so the
   in-list order below is exactly the runtime order. The script ships no .d.ts;
   the guard runs only when invoked directly, so importing the helper is inert. */

import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
// @ts-expect-error — standalone install helper ships no .d.ts; plain JS.
import { coquiPipInstallSteps, coquiExtrasPipSteps, findVenvPython, COQUI_VERIFY_CODE } from '../../tts-sidecar/scripts/install-coqui.mjs';

const CONSTRAINTS = '/tmp/base-constraints.txt';

describe('coquiPipInstallSteps', () => {
  const steps = coquiPipInstallSteps(CONSTRAINTS);

  it('installs coqui-tts, then torchcodec, then the CJK phonemizers, in that order', () => {
    const pkgs = steps.map((s: { args: string[] }) => {
      const i = s.args.indexOf('install');
      return s.args[i + 1];
    });
    // First package named per step; the phonemizer step names pypinyin first.
    expect(pkgs).toEqual(['coqui-tts', 'torchcodec', 'pypinyin']);
  });

  it('installs torchcodec (without it, import TTS raises on torch>=2.9)', () => {
    const codec = steps.find((s: { args: string[] }) => s.args.includes('torchcodec'));
    expect(codec, 'torchcodec step must exist').toBeTruthy();
  });

  it('installs the XTTS CJK phonemizers (zh needs pypinyin; ja needs cutlet + unidic-lite dict)', () => {
    const cjk = steps.find((s: { args: string[] }) => s.args.includes('pypinyin'));
    expect(cjk, 'CJK phonemizer step must exist').toBeTruthy();
    // unidic-lite must be named explicitly — cutlet doesn't depend on it.
    expect(cjk!.args).toEqual(
      expect.arrayContaining(['pypinyin', 'cutlet', 'unidic-lite']),
    );
    // NOT --no-deps here: cutlet's transitive deps (fugashi/jaconv/mojimoji) are wanted.
    expect(cjk!.args).not.toContain('--no-deps');
  });

  it('installs spacy (text-splitting, #2017) alongside the CJK phonemizers, not the base manifest', () => {
    const cjk = steps.find((s: { args: string[] }) => s.args.includes('pypinyin'));
    expect(cjk, 'CJK phonemizer step must exist').toBeTruthy();
    expect(cjk!.args.some((a: string) => a.startsWith('spacy'))).toBe(true);
    // Plain spacy, never the [ja] extra (SudachiPy/sudachidict-core, #2038).
    expect(cjk!.args.some((a: string) => a.startsWith('spacy[ja]'))).toBe(false);
  });

  it('--extras-only runs exactly the spacy/SudachiPy step, and not coqui-tts/torchcodec (#4961)', () => {
    const extras = coquiExtrasPipSteps(CONSTRAINTS) as { label: string; args: string[] }[];
    expect(extras).toHaveLength(1);
    expect(extras[0]).toEqual(steps[steps.length - 1]); // same object content: one source of truth
    expect(extras[0].args).toEqual(expect.arrayContaining(['spacy>=3.8,<4.0', 'sudachipy', 'sudachidict-core']));
    expect(extras[0].args).not.toContain('coqui-tts');
    expect(extras[0].args).not.toContain('torchcodec');
  });

  it('--extras-only adds --force-reinstall to that step only when asked (the boot retry, #4961)', () => {
    const plain = coquiExtrasPipSteps(CONSTRAINTS) as { args: string[] }[];
    expect(plain[0].args).not.toContain('--force-reinstall');
    const forced = coquiExtrasPipSteps(CONSTRAINTS, { forceReinstall: true }) as { args: string[] }[];
    expect(forced[0].args).toEqual([...plain[0].args, '--force-reinstall']);
    // the full installer's steps never carry it
    for (const s of steps as { args: string[] }[]) expect(s.args).not.toContain('--force-reinstall');
  });

  it('main() reads --force-reinstall from argv and hands it to the extras step (#4961)', () => {
    const src = readFileSync(join(__dirname, '..', '..', 'tts-sidecar', 'scripts', 'install-coqui.mjs'), 'utf8');
    expect(src).toMatch(/coquiExtrasPipSteps\(constraints, \{ forceReinstall: process\.argv\.includes\('--force-reinstall'\) \}\)/);
  });

  it('never passes -U / --upgrade (must not perturb the pinned torch/coqui)', () => {
    for (const s of steps as { args: string[] }[]) {
      expect(s.args).not.toContain('-U');
      expect(s.args).not.toContain('--upgrade');
    }
  });

  it('installs torchcodec with --no-deps so it can never change the pinned torch', () => {
    const codec = steps.find((s: { args: string[] }) => s.args.includes('torchcodec'))!;
    expect(codec.args).toContain('--no-deps');
  });

  it('constrains coqui-tts by the passed constraints file', () => {
    const coqui = steps.find((s: { args: string[] }) => s.args.includes('coqui-tts'))!;
    expect(coqui.args).toContain('-c');
    expect(coqui.args).toContain(CONSTRAINTS);
  });
});

describe('COQUI_VERIFY_CODE', () => {
  it('exercises the real patch rather than merely importing TTS', () => {
    expect(COQUI_VERIFY_CODE).toContain('patched_xtts_load_audio');
    expect(COQUI_VERIFY_CODE).toContain('xtts_audio_io');
  });

  it('round-trips a generated WAV, so a silently-broken decode fails the install', () => {
    expect(COQUI_VERIFY_CODE).toContain('wave');
    expect(COQUI_VERIFY_CODE).toMatch(/get_conditioning_latents|load_audio/);
  });

  it('needs no model weights, so it can run before the prefetch', () => {
    expect(COQUI_VERIFY_CODE).not.toContain('xtts_v2');
  });

  it('uses a non-silent buffer, so XTTS\'s range guard does not log "Error with" at the user', () => {
    expect(COQUI_VERIFY_CODE).not.toContain('np.zeros');
  });

  it('is actually wired into the installer, not merely exported', () => {
    // Without this, COQUI_VERIFY_CODE could be exported and never invoked and
    // every other assertion here would still pass.
    const src = readFileSync(
      new URL('../../tts-sidecar/scripts/install-coqui.mjs', import.meta.url),
      'utf8',
    );
    const verifyAt = src.indexOf('COQUI_VERIFY_CODE]');
    const prefetchAt = src.indexOf('Pre-fetching XTTS v2');
    expect(verifyAt, 'verification step must be invoked').toBeGreaterThan(-1);
    expect(verifyAt, 'must run BEFORE the 1.8 GB prefetch').toBeLessThan(prefetchAt);
  });
});

/* #4961 review S1 — the versioned-directory layout keeps the venv at
   SIDECAR_VENV_DIR (launch.mjs), with no `.venv` in the release folder. The
   installer must honour it (the server's spawn inherits the variable). */
describe('findVenvPython (SIDECAR_VENV_DIR)', () => {
  const rel = process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python'];

  it('resolves the python inside the override venv', () => {
    const venv = mkdtempSync(join(tmpdir(), 'coqui-venv-'));
    try {
      mkdirSync(join(venv, rel[0]), { recursive: true });
      writeFileSync(join(venv, ...rel), '');
      expect(findVenvPython({ SIDECAR_VENV_DIR: venv })).toBe(join(venv, ...rel));
    } finally {
      rmSync(venv, { recursive: true, force: true });
    }
  });

  it('returns null (no silent fallback to <sidecar>/.venv) when the override venv has no python', () => {
    const venv = mkdtempSync(join(tmpdir(), 'coqui-venv-'));
    try {
      expect(findVenvPython({ SIDECAR_VENV_DIR: venv })).toBeNull();
    } finally {
      rmSync(venv, { recursive: true, force: true });
    }
  });
});

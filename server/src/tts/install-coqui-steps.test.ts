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
import { coquiPipInstallSteps, coquiExtrasPipSteps, parseRetryPins, findVenvPython, COQUI_VERIFY_CODE, COQUI_PREFETCH_CODE, prefetchOutcomeLines } from '../../tts-sidecar/scripts/install-coqui.mjs';

const CONSTRAINTS = '/tmp/base-constraints.txt';

describe('coquiPipInstallSteps', () => {
  const steps = coquiPipInstallSteps(CONSTRAINTS);

  it('installs coqui-tts, then torchcodec, then the CJK phonemizers, in that order', () => {
    const pkgs = steps.map((s: { args: string[] }) => {
      const i = s.args.indexOf('install');
      return s.args[i + 1];
    });
    // First package named per step; the phonemizer step names pypinyin first.
    expect(pkgs).toEqual(['coqui-tts==0.27.5', 'torchcodec', 'pypinyin']);
  });

  it('installs six in the same constrained step as coqui-tts (#6044: undeclared transitive dependency)', () => {
    expect(steps[0].args).toEqual(['-m', 'pip', 'install', 'coqui-tts==0.27.5', 'six', '-c', CONSTRAINTS]);
  });

  it('pins coqui-tts to an exact version (#6136: 0.28.0 moved the XTTS weights away from where both detectors look)', () => {
    const coqui = steps[0].args.filter((a: string) => a.startsWith('coqui-tts'));
    expect(coqui).toHaveLength(1);
    expect(coqui[0]).toMatch(/^coqui-tts==\d+\.\d+\.\d+$/);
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
    expect(extras[0].args.some((a: string) => a.startsWith('coqui-tts'))).toBe(false);
    expect(extras[0].args).not.toContain('torchcodec');
  });

  it('--extras-only with no pins (a first-time install) is the plain extras step, byte for byte (#4961)', () => {
    const plain = coquiExtrasPipSteps(CONSTRAINTS) as { args: string[] }[];
    expect(plain).toEqual([steps[steps.length - 1]]);
    expect(coquiExtrasPipSteps(CONSTRAINTS, { retryPins: undefined })).toEqual(plain);
  });

  it('the marker retry reinstalls ONLY the three text-split packages at their installed versions, no deps (#4961 N5)', () => {
    const pins = ['spacy==3.8.14', 'SudachiPy==0.6.11', 'SudachiDict-core==20260723'];
    const forced = coquiExtrasPipSteps(CONSTRAINTS, { retryPins: pins }) as { args: string[] }[];
    expect(forced).toHaveLength(1); // nothing absent: no fallback step
    expect(forced[0].args).toEqual([
      '-m', 'pip', 'install', '--ignore-installed', '--no-deps',
      'spacy==3.8.14', 'SudachiPy==0.6.11', 'SudachiDict-core==20260723',
    ]);
  });

  it('a package with no installed version falls back to the normal extras step, with no force flag (#4961 N5)', () => {
    const plain = coquiExtrasPipSteps(CONSTRAINTS) as { args: string[] }[];
    // SudachiPy absent: spacy + SudachiDict-core are repaired in place, then the normal step installs the rest.
    const partial = coquiExtrasPipSteps(CONSTRAINTS, { retryPins: ['spacy==3.8.14', 'SudachiDict-core==20260723'] }) as { args: string[] }[];
    expect(partial).toHaveLength(2);
    expect(partial[0].args).toEqual(['-m', 'pip', 'install', '--ignore-installed', '--no-deps', 'spacy==3.8.14', 'SudachiDict-core==20260723']);
    expect(partial[1]).toEqual(plain[0]);
    // none installed: only the normal step
    expect(coquiExtrasPipSteps(CONSTRAINTS, { retryPins: [] })).toEqual(plain);
  });

  it('parseRetryPins keeps only <dist>==<version> lines for the three text-split distributions', () => {
    expect(parseRetryPins('spacy==3.8.14\r\nSudachiPy==0.6.11\nnoise\nnumpy==2.5.5\n\nSudachiDict-core==1\n')).toEqual([
      'spacy==3.8.14', 'SudachiPy==0.6.11', 'SudachiDict-core==1',
    ]);
    expect(parseRetryPins('')).toEqual([]);
  });

  it('main() reads --force-reinstall from argv, asks the venv for the installed versions, and hands them to the extras step (#4961)', () => {
    const src = readFileSync(join(__dirname, '..', '..', 'tts-sidecar', 'scripts', 'install-coqui.mjs'), 'utf8');
    expect(src).toMatch(/process\.argv\.includes\('--force-reinstall'\)/);
    expect(src).toMatch(/text_split_deps\.py'\), '--versions'\]/);
    expect(src).toMatch(/coquiExtrasPipSteps\(constraints, \{ retryPins \}\)/);
  });

  it('no extras or retry step ever lets pip re-resolve the closure: -U / --upgrade / --force-reinstall need --no-deps', () => {
    const pins = ['spacy==3.8.14', 'SudachiPy==0.6.11', 'SudachiDict-core==20260723'];
    const all = [
      ...coquiExtrasPipSteps(CONSTRAINTS),
      ...coquiExtrasPipSteps(CONSTRAINTS, { retryPins: pins }),
      ...coquiExtrasPipSteps(CONSTRAINTS, { retryPins: [pins[0]] }),
      ...coquiExtrasPipSteps(CONSTRAINTS, { retryPins: [] }),
    ] as { args: string[] }[];
    expect(all.length).toBeGreaterThan(0);
    for (const s of all) {
      const resolves = s.args.some((a) => a === '-U' || a === '--upgrade' || a === '--force-reinstall' || a === '--upgrade-strategy');
      if (resolves) expect(s.args).toContain('--no-deps');
    }
    // and the retry step in particular never carries them at all
    const forced = coquiExtrasPipSteps(CONSTRAINTS, { retryPins: pins })[0] as { args: string[] };
    for (const f of ['-U', '--upgrade', '--force-reinstall']) expect(forced.args).not.toContain(f);
  });

  it('never passes -U / --upgrade / --force-reinstall in the full installer (must not perturb the pinned torch/coqui)', () => {
    for (const s of steps as { args: string[] }[]) {
      expect(s.args).not.toContain('-U');
      expect(s.args).not.toContain('--upgrade');
      expect(s.args).not.toContain('--force-reinstall');
    }
  });

  it('installs torchcodec with --no-deps so it can never change the pinned torch', () => {
    const codec = steps.find((s: { args: string[] }) => s.args.includes('torchcodec'))!;
    expect(codec.args).toContain('--no-deps');
  });

  it('constrains coqui-tts by the passed constraints file', () => {
    const coqui = steps.find((s: { args: string[] }) => s.args.some((a) => a.startsWith('coqui-tts')))!;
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

  it('imports six before the marker print, so a missing six fails at the verify step (#6044)', () => {
    const six = COQUI_VERIFY_CODE.indexOf('import six');
    const marker = COQUI_VERIFY_CODE.indexOf('print(');
    expect(six, 'import six must be present').toBeGreaterThan(-1);
    expect(six).toBeLessThan(marker);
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

  it('does not tell the user to re-run the install for a missing module; it points at the report (#6044)', () => {
    // A missing module is deterministic: step 1 already installed six, so a
    // module still missing is a different undeclared dependency and a re-run
    // repeats the same pip steps and fails the same way.
    const src = readFileSync(
      new URL('../../tts-sidecar/scripts/install-coqui.mjs', import.meta.url),
      'utf8',
    );
    expect(src).not.toMatch(/run the install again/i);
    expect(src).toContain('names a missing module');
    expect(src).toContain('https://github.com/dudarenok-maker/Castwright/issues');
  });
});

describe('the Transformers 5 stand-in in the python -c strings (#1228)', () => {
  it.each([
    ['COQUI_VERIFY_CODE', COQUI_VERIFY_CODE, 'import TTS.tts.models.xtts'],
    ['COQUI_PREFETCH_CODE', COQUI_PREFETCH_CODE, 'from TTS.utils.manage'],
  ])('%s calls prepare_coqui_import() before it imports Coqui', (_name, code, coquiImport) => {
    const call = code.indexOf('\nprepare_coqui_import()');
    expect(call, 'the call must be a line of its own').toBeGreaterThan(-1);
    expect(code.indexOf('from coqui_compat import prepare_coqui_import')).toBeGreaterThan(-1);
    expect(call).toBeLessThan(code.indexOf(coquiImport));
  });
});

describe('COQUI_PREFETCH_CODE / prefetchOutcomeLines (#6045)', () => {
  it('downloads through ModelManager and never constructs the model', () => {
    expect(COQUI_PREFETCH_CODE).toContain('ModelManager');
    expect(COQUI_PREFETCH_CODE).toContain('download_model');
    expect(COQUI_PREFETCH_CODE).not.toContain('TTS(');
    expect(COQUI_PREFETCH_CODE).toContain('[install-coqui] prefetch ok');
  });

  it('enables the tqdm progress bar so the installer idle watchdog sees output', () => {
    expect(COQUI_PREFETCH_CODE).toContain('ModelManager(progress_bar=True)');
  });

  it('a failed pre-fetch is a WARN that points at the first load, not a FAIL', () => {
    const lines = prefetchOutcomeLines(1);
    expect(lines[0]).toMatch(/^WARN:/);
    expect(lines.join('\n')).toMatch(/first time you load it/);
    expect(lines.join('\n')).not.toContain('FAIL:');
  });

  it('does not claim downloads resume (ModelManager restarts each file from zero)', () => {
    expect(prefetchOutcomeLines(1).join('\n')).not.toMatch(/resume/i);
  });

  it('a successful pre-fetch prints nothing extra', () => {
    expect(prefetchOutcomeLines(0)).toEqual([]);
  });

  it('main() runs the pre-fetch non-fatally (no exit(1) after it)', () => {
    const src = readFileSync(
      new URL('../../tts-sidecar/scripts/install-coqui.mjs', import.meta.url),
      'utf8',
    );
    const at = src.indexOf('COQUI_PREFETCH_CODE]');
    expect(at, 'pre-fetch must be invoked').toBeGreaterThan(-1);
    const doneAt = src.indexOf("step('Done. Coqui XTTS v2 installed.')");
    expect(src.slice(at, doneAt)).not.toContain('process.exit');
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
      rmSync(venv, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('returns null (no silent fallback to <sidecar>/.venv) when the override venv has no python', () => {
    const venv = mkdtempSync(join(tmpdir(), 'coqui-venv-'));
    try {
      expect(findVenvPython({ SIDECAR_VENV_DIR: venv })).toBeNull();
    } finally {
      rmSync(venv, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

/* #6045 review pass 2 — the shipped install-coqui.sh / .ps1 once ran their own
   `TTS(...)` pre-fetch (constructs the model; a failure exited 1) with TTS_HOME
   pointed at voices/coqui, a directory the runtime and the detector never read.
   They are now thin wrappers that delegate to install-coqui.mjs, so there is one
   installer with one pre-fetch and one weights location. */
describe('install-coqui.sh / install-coqui.ps1 wrappers', () => {
  const scriptsDir = join(__dirname, '..', '..', 'tts-sidecar', 'scripts');
  for (const name of ['install-coqui.sh', 'install-coqui.ps1']) {
    const src = readFileSync(join(scriptsDir, name), 'utf8');
    // Strip comment lines so the explanatory header may still name what it replaced.
    const code = src
      .split(/\r?\n/)
      .filter((l) => !l.trim().startsWith('#'))
      .join('\n');

    it(`${name} delegates to install-coqui.mjs`, () => {
      expect(code).toContain('install-coqui.mjs');
      expect(code).toMatch(/\bnode\b/);
    });

    it(`${name} no longer constructs TTS(...) or sets TTS_HOME`, () => {
      expect(code).not.toMatch(/TTS\s*\(/);
      expect(code).not.toContain('TTS_HOME');
      expect(code).not.toContain('voices/coqui');
      expect(code).not.toContain('voices\\coqui');
    });
  }
});

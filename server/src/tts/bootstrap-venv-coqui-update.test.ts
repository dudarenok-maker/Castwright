/* #6265 — a requirements update in place also moves Coqui's packages when the
   image ships a tested version list (PIP_CONSTRAINT) and Coqui is installed.
   node:child_process is mocked, runPip and runPython are injected: no Python,
   no pip. */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  // main() looks for the GPU through this: no real PowerShell or lspci.
  execSync: vi.fn(() => ''),
  spawnSync: vi.fn(),
}));

import { spawnSync } from 'node:child_process';
import {
  main,
  installForProfile,
  venvPythonPath,
  // @ts-expect-error — standalone install script ships no .d.ts; helpers are plain JS.
} from '../../tts-sidecar/scripts/bootstrap-venv.mjs';
import {
  coquiPipInstallSteps,
  COQUI_VERIFY_CODE,
  COQUI_PREFETCH_CODE,
  // @ts-expect-error — standalone install script ships no .d.ts; helpers are plain JS.
} from '../../tts-sidecar/scripts/install-coqui.mjs';
// @ts-expect-error — standalone install script ships no .d.ts; helpers are plain JS.
import { writeSanitizedConstraintsFile } from '../../tts-sidecar/scripts/pip-constraints.mjs';
import { readStamp, writeStamp, resolveRequired } from '../../tts-sidecar/scripts/venv-migration.mjs';

const SIDECAR_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'tts-sidecar');
const NOTICE = "[bootstrap-venv] Updating Coqui's packages to the tested versions";

interface Call {
  kind: 'runtime' | 'spawn';
  args: string[];
  /** The stamp's reqHash at the moment of the call. */
  stampHash: string | undefined;
}

let venvDir: string;
let listFile: string;
let venvPy: string;
let calls: Call[];
let output: string;
let probe: { status: number | null; stdout: string; error?: Error };
/** A pip step whose args include this string fails. */
let failStep: string | null;
/** The exit status of that step; null is a process killed by a signal. */
let failStatus: number | null;
let argv: string[];

function record(kind: Call['kind'], args: string[]) {
  calls.push({ kind, args, stampHash: readStamp(venvDir)?.reqHash });
}

const runPip = (args: string[]) => {
  record('runtime', args);
  return true;
};

/** Passes the call on to the mocked spawnSync, which records and answers it. */
const runPython = (py: string, args: string[]) => spawnSync(py, args, { windowsHide: true });

beforeEach(() => {
  venvDir = mkdtempSync(join(tmpdir(), 'coqui-update-'));
  listFile = join(venvDir, 'constraints.txt');
  writeFileSync(listFile, 'numpy==2.0.0\n');
  venvPy = venvPythonPath(venvDir, process.platform);
  calls = [];
  output = '';
  probe = { status: 0, stdout: 'yes\n' };
  failStep = null;
  failStatus = 1;
  argv = process.argv;
  vi.stubEnv('SIDECAR_VENV_DIR', venvDir);
  vi.stubEnv('ACCELERATOR', 'cpu');
  vi.stubEnv('PIP_CONSTRAINT', listFile);
  vi.mocked(spawnSync).mockReset();
  vi.mocked(spawnSync).mockImplementation(((_cmd: string, args: string[]) => {
    record('spawn', args);
    if (args[0] === '-c' && args[1].includes('coqui-tts')) return probe;
    return { status: failStep && args.includes(failStep) ? failStatus : 0, stdout: '' };
  }) as unknown as typeof spawnSync);
  const capture = (chunk: unknown) => {
    output += String(chunk);
    return true;
  };
  vi.spyOn(process.stdout, 'write').mockImplementation(capture);
  vi.spyOn(process.stderr, 'write').mockImplementation(capture);
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new Error(`exit ${code}`);
  }) as never);
});

afterEach(() => {
  process.argv = argv;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(venvDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** An existing venv whose requirements have drifted from this release's. */
function driftedVenv(reqHash = 'old') {
  mkdirSync(dirname(venvPy), { recursive: true });
  writeFileSync(venvPy, '');
  const { pythonTag } = resolveRequired(SIDECAR_DIR, 'cpu');
  writeStamp(venvDir, { pythonTag, profile: 'cpu', reqHash });
}

const newHash = () => resolveRequired(SIDECAR_DIR, 'cpu').reqHash;

/** The pip calls the runtime update alone makes on this platform. */
function runtimeCalls(): string[][] {
  const out: string[][] = [];
  installForProfile(
    venvPy,
    'cpu',
    (a: string[]) => {
      out.push(a);
      return true;
    },
    process.platform,
    null,
  );
  output = '';
  return out;
}

const coquiSteps = (): { args: string[]; failMsg: string }[] =>
  coquiPipInstallSteps(
    writeSanitizedConstraintsFile(join(SIDECAR_DIR, 'requirements', 'base.txt')),
  );

const spawned = () => calls.filter((c) => c.kind === 'spawn');
const pipSpawns = () => spawned().filter((c) => c.args[0] !== '-c');

describe('bootstrap-venv main(): Coqui packages follow the tested version list (#6265)', () => {
  it('installs the runtime, then the Coqui steps in order, then writes the new stamp', () => {
    const runtime = runtimeCalls();
    driftedVenv();

    main({ runPip, runPython });

    expect(calls.map((c) => c.kind)).toEqual([
      ...runtime.map(() => 'runtime'),
      'spawn', // the installed-check
      ...coquiSteps().map(() => 'spawn'),
    ]);
    expect(calls.slice(0, runtime.length).map((c) => c.args)).toEqual(runtime);
    expect(pipSpawns().map((c) => c.args)).toEqual(coquiSteps().map((s) => s.args));
    expect(calls.map((c) => c.stampHash)).toEqual(calls.map(() => 'old'));
    expect(readStamp(venvDir)?.reqHash).toBe(newHash());
    expect(vi.mocked(spawnSync).mock.calls.map((c) => c[0])).toEqual(spawned().map(() => venvPy));
    expect(output).toContain(NOTICE);
  });

  it('asks importlib.metadata for the coqui-tts distribution', () => {
    driftedVenv();

    main({ runPip, runPython });

    expect(spawned()[0].args[1]).toContain('importlib.metadata');
    expect(spawned()[0].args[1]).toContain("'coqui-tts'");
  });

  it('runs no Coqui step when Coqui is not installed, and writes the stamp', () => {
    probe = { status: 0, stdout: 'no\n' };
    driftedVenv();

    main({ runPip, runPython });

    expect(pipSpawns()).toEqual([]);
    expect(output).not.toContain(NOTICE);
    expect(readStamp(venvDir)?.reqHash).toBe(newHash());
  });

  it.each([
    ['the check exits non-zero', { status: 1, stdout: '' }],
    ['the check cannot be spawned', { status: null, stdout: '', error: new Error('ENOENT') }],
    ['the check prints neither answer', { status: 0, stdout: '' }],
    ['the check is killed by a signal', { status: null, stdout: 'yes\n' }],
  ])('fails without a stamp when %s', (_name, result) => {
    probe = result;
    driftedVenv();

    expect(() => main({ runPip, runPython })).toThrow('exit 1');

    expect(pipSpawns()).toEqual([]);
    expect(output).toContain('FAIL: could not check whether Coqui is installed');
    expect(readStamp(venvDir)?.reqHash).toBe('old');
  });

  it.each([
    [0, 'coqui-tts==0.27.5'],
    [1, 'torchcodec'],
    [2, 'pypinyin'],
  ])('step %i failing exits 1, writes no stamp and runs no later step', (index, marker) => {
    failStep = marker;
    driftedVenv();

    expect(() => main({ runPip, runPython })).toThrow('exit 1');

    expect(pipSpawns()).toHaveLength(index + 1);
    expect(output).toContain(coquiSteps()[index].failMsg);
    expect(readStamp(venvDir)?.reqHash).toBe('old');
  });

  it('a step killed by a signal exits 1 and writes no stamp', () => {
    failStep = 'torchcodec';
    failStatus = null;
    driftedVenv();

    expect(() => main({ runPip, runPython })).toThrow('exit 1');

    expect(pipSpawns()).toHaveLength(2);
    expect(output).toContain(coquiSteps()[1].failMsg);
    expect(readStamp(venvDir)?.reqHash).toBe('old');
  });

  it('by default captures the check and lets the steps write to the console', () => {
    // spawnSync is mocked in this file, so lifting the refusal runs nothing.
    vi.stubEnv('VITEST', '');
    driftedVenv();

    main({ runPip });

    const [check, ...steps] = vi.mocked(spawnSync).mock.calls.map((c) => c[2]);
    expect(check).toEqual({ encoding: 'utf8', windowsHide: true });
    expect(steps).toEqual(coquiSteps().map(() => ({ stdio: 'inherit', windowsHide: true })));
  });

  it.each([
    ['there is no PIP_CONSTRAINT', () => undefined],
    ['PIP_CONSTRAINT names a missing file', () => join(venvDir, 'missing.txt')],
  ])('makes only the runtime calls when %s', (_name, value) => {
    vi.stubEnv('PIP_CONSTRAINT', value());
    const runtime = runtimeCalls();
    driftedVenv();

    main({ runPip, runPython });

    expect(calls.map((c) => c.args)).toEqual(runtime);
    expect(spawnSync).toHaveBeenCalledTimes(0);
    expect(readStamp(venvDir)?.reqHash).toBe(newHash());
  });

  it('never runs the weights download or the audio check', () => {
    driftedVenv();

    main({ runPip, runPython });

    const everyArg = calls.flatMap((c) => c.args);
    expect(everyArg).not.toContain(COQUI_PREFETCH_CODE);
    expect(everyArg).not.toContain(COQUI_VERIFY_CODE);
    expect(spawned().filter((c) => c.args[0] === '-c')).toHaveLength(1);
  });

  it('runs no Coqui step on a fresh install', () => {
    process.argv = ['node', 'bootstrap-venv.mjs', 'python3'];

    main({ runPip, runPython });

    const coquiCalls = spawned().filter(
      (c) => c.args.includes('pip') || c.args.join(' ').includes('coqui-tts'),
    );
    expect(coquiCalls).toEqual([]);
    expect(readStamp(venvDir)?.reqHash).toBe(newHash());
  });

  it('runs no Coqui step on an up-to-date runtime', () => {
    driftedVenv(newHash());

    main({ runPip, runPython });

    expect(calls).toEqual([]);
  });
});

describe('bootstrap-venv main(): a runtime whose AMD card fell back to the CPU (#6340)', () => {
  const FELL_BACK = 'the AMD card could not be used earlier';

  beforeEach(() => {
    vi.stubEnv('ACCELERATOR', 'amd');
  });

  it('is up to date, and says that Rebuild tries the card again', () => {
    driftedVenv(newHash());
    writeFileSync(
      join(venvDir, '.accelerator-fallback.json'),
      JSON.stringify({ requested: 'amd', effective: 'cpu', reason: 'card-unsupported' }),
    );

    main({ runPip, runPython });

    expect(process.exit).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    expect(output).toContain(FELL_BACK);
    expect(output).toContain('Rebuild');
  });

  it('without the marker still asks for a reinstall, and does not say it', () => {
    driftedVenv(newHash());

    expect(() => main({ runPip, runPython })).toThrow('exit 1');

    expect(output).toContain('fresh reinstall');
    expect(output).not.toContain(FELL_BACK);
  });
});

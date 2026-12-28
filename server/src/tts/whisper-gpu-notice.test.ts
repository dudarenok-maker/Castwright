/* #6319 — the Whisper graphics card library: installed at start and after a
   runtime job, and the notice that says where Whisper stands. Offline: stubbed
   detect and library probes, a fake pip child. */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import {
  ensureWhisperGpuLibrary,
  ensureWhisperGpuLibraryAfterBoot,
  getWhisperGpuNotice,
} from './whisper-gpu-notice.js';
import {
  registerWhisperInstall,
  WhisperInstallBootstrap,
  type WhisperInstallOptions,
} from './whisper-install-bootstrap.js';
import { setAfterRuntimeInstalled, VenvBootstrap } from './venv-bootstrap.js';
import type { WhisperGpuLibrary } from './whisper-gpu-library.js';
import type { WhisperInstallState } from './whisper-install-detect.js';

const MISSING =
  'Whisper is set to run on the graphics card, but it needs one more download (about 600 MB). Until then it runs on the CPU.';
const INSTALLING =
  'Downloading what Whisper needs to run on the graphics card (about 600 MB). Until it is done, Whisper runs on the CPU.';
const INSTALLING_ON_CARD =
  'Downloading what Whisper needs to run on the graphics card (about 600 MB).';
const INSTALLED = 'Whisper can use the graphics card now.';
const FAILED =
  'Whisper runs on the CPU, because its graphics card library could not be installed. Check your internet connection and free disk space, then try again.';
const FAILED_ON_CARD =
  'The graphics card library for Whisper could not be installed. Check your internet connection and free disk space, then try again.';
const NOT_WORKING =
  'Whisper runs on the CPU, because it could not use the graphics card. The server log has the details.';

/** A pip child that ends only when the test says so. */
function fakeChild() {
  const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  return child;
}

interface Machine {
  state: WhisperInstallState;
  library: WhisperGpuLibrary;
  pips: ReturnType<typeof fakeChild>[];
  install: WhisperInstallBootstrap;
}

function machine(
  over: { state?: WhisperInstallState; library?: WhisperGpuLibrary } & Partial<WhisperInstallOptions> = {},
): Machine {
  const { state = 'ready', library = 'missing', ...opts } = over;
  const m = { state, library, pips: [] } as unknown as Machine;
  m.install = new WhisperInstallBootstrap({
    repoRoot: '/repo',
    detectFn: () => m.state,
    gpuLibraryFn: () => m.library,
    spawnFn: () => {
      const child = fakeChild();
      m.pips.push(child);
      return child as never;
    },
    ...opts,
  });
  registerWhisperInstall(m.install);
  return m;
}

/** End the pip step; on success the library files appear. */
async function endPip(m: Machine, code = 0): Promise<void> {
  if (code === 0) m.library = 'present';
  m.pips.at(-1)!.emit('close', code);
  await vi.waitFor(() => expect(m.install.getRunningJob()).toBeNull());
}

const notice = (asrGpuReady?: boolean | null) => getWhisperGpuNotice({ asrGpuReady });

beforeEach(() => {
  vi.stubEnv('ASR_DEVICE', 'cuda');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  setAfterRuntimeInstalled(null);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('ensureWhisperGpuLibrary', () => {
  it('chosen and missing: starts one job, however often it is asked', async () => {
    const m = machine();
    await ensureWhisperGpuLibrary();
    await ensureWhisperGpuLibrary();
    expect(m.pips).toHaveLength(1);
    expect(m.install.getRunningJob()?.libraryStep).toBe('running');
  });

  it.each([
    ['the library is present', { library: 'present' as const }],
    ['the machine needs none', { library: 'not-needed' as const }],
    ['the machine cannot use one', { library: 'unsupported' as const }],
    ['Whisper is not installed', { state: 'not-installed' as const }],
    ['the Whisper model is missing', { state: 'model-missing' as const }],
  ])('starts nothing when %s', async (_name, over) => {
    const m = machine(over);
    await ensureWhisperGpuLibrary();
    expect(m.install.getActiveJob()).toBeNull();
  });

  it('on the CPU: starts nothing and there is no notice', async () => {
    vi.stubEnv('ASR_DEVICE', 'cpu');
    const m = machine();
    await ensureWhisperGpuLibrary();
    expect(m.install.getActiveJob()).toBeNull();
    expect(await notice(false)).toBeNull();
  });

  it('starts nothing once the server is shutting down', async () => {
    const m = machine();
    await ensureWhisperGpuLibrary({ isShuttingDown: () => true });
    expect(m.install.getActiveJob()).toBeNull();
  });

  it('never rejects', async () => {
    machine({
      detectFn: () => {
        throw new Error('unreadable');
      },
    });
    await expect(ensureWhisperGpuLibrary()).resolves.toBeUndefined();
  });

  it('a failed install, then a restart, tries again', async () => {
    const first = machine();
    await ensureWhisperGpuLibrary();
    await endPip(first, 1);
    const afterRestart = machine();
    await ensureWhisperGpuLibrary();
    expect(afterRestart.pips).toHaveLength(1);
  });
});

describe('ensureWhisperGpuLibraryAfterBoot', () => {
  it('the engine start does not wait for the library', async () => {
    /* Neither the look at the files nor pip ever ends. */
    machine({ detectFn: () => new Promise<WhisperInstallState>(() => {}) });
    const startEngine = vi.fn(async () => {});
    void ensureWhisperGpuLibraryAfterBoot(startEngine);
    expect(startEngine).toHaveBeenCalledTimes(1);
  });

  it('installs after a boot that started no engine (auto-start off)', async () => {
    const m = machine();
    let booted!: () => void;
    const done = ensureWhisperGpuLibraryAfterBoot(() => new Promise<void>((r) => (booted = r)));
    expect(m.pips).toHaveLength(0);
    booted();
    await done;
    await vi.waitFor(() => expect(m.pips).toHaveLength(1));
  });

  it('installs after a rebuild', async () => {
    const m = machine({ library: 'present' });
    await ensureWhisperGpuLibraryAfterBoot(async () => {});
    expect(m.pips).toHaveLength(0);

    m.library = 'missing'; // the rebuild removed it with the runtime
    let present = true;
    const venv = new VenvBootstrap({
      repoRoot: '/repo-without-a-runtime',
      detectVenvFn: () => (present ? 'complete' : 'absent'),
      findPythonFn: () => ({ cmd: 'py', args: [] }),
      getSupervisorFn: () => null,
      spawnFn: (_cmd, args) => {
        const child = fakeChild();
        if (!args.includes('--check')) present = true;
        queueMicrotask(() => child.emit('close', 0));
        return child as never;
      },
    });
    present = false;
    const job = await venv.waitFor(venv.start({ mode: 'rebuild' }).id);
    expect(job.status).toBe('installed');
    await vi.waitFor(() => expect(m.pips).toHaveLength(1));
  });
});

describe('getWhisperGpuNotice', () => {
  it.each([
    [null, MISSING],
    [false, MISSING],
    [undefined, MISSING], // an older sidecar without asr_gpu_ready
  ])('missing, asr_gpu_ready %s', async (ready, message) => {
    machine();
    expect(await notice(ready)).toEqual({ status: 'missing', message });
  });

  it('says nothing about a missing library while Whisper uses the card', async () => {
    machine();
    expect(await notice(true)).toBeNull();
  });

  it('says nothing when Whisper is not installed', async () => {
    machine({ state: 'not-installed' });
    expect(await notice(null)).toBeNull();
  });

  it.each([true, false, null])('nothing with the library present, asr_gpu_ready %s, unless false', async (ready) => {
    machine({ library: 'present' });
    expect(await notice(ready)).toEqual(
      ready === false ? { status: 'not-working', message: NOT_WORKING } : null,
    );
  });

  it.each([
    [true, INSTALLING_ON_CARD],
    [false, INSTALLING],
    [null, INSTALLING],
  ])('installing, asr_gpu_ready %s', async (ready, message) => {
    machine();
    await ensureWhisperGpuLibrary();
    expect(await notice(ready)).toEqual({ status: 'installing', message });
  });

  it.each([
    [true, FAILED_ON_CARD],
    [false, FAILED],
    [null, FAILED],
  ])('failed, asr_gpu_ready %s', async (ready, message) => {
    const m = machine();
    await ensureWhisperGpuLibrary();
    await endPip(m, 1);
    expect(await notice(ready)).toEqual({ status: 'failed', message });
  });

  it('drops the failure once the library is there', async () => {
    const m = machine();
    await ensureWhisperGpuLibrary();
    await endPip(m, 1);
    m.library = 'present';
    expect(await notice(null)).toBeNull();
  });

  /* The voice engine reports null, not false, after a transcription on the CPU
     that lacked the library. */
  it.each([true, null])('installed after the job, asr_gpu_ready %s', async (ready) => {
    const m = machine();
    expect((await notice(null))?.status).toBe('missing');
    await ensureWhisperGpuLibrary();
    await endPip(m);
    expect(await notice(ready)).toEqual({ status: 'installed', message: INSTALLED });
  });

  it('not-working comes before installed', async () => {
    const m = machine();
    await ensureWhisperGpuLibrary();
    await endPip(m);
    expect(await notice(false)).toEqual({ status: 'not-working', message: NOT_WORKING });
  });
});

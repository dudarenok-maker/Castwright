/* Plan 61 — install-bootstrap state machine.
 *
 * Drives the full
 *   idle → detecting → downloading → installing → installed
 * sweep with fully stubbed http + spawn + detect. No real network, no
 * real process spawn — the suite must pass on CI runners with no
 * Ollama installed. */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  InstallBootstrap,
  defaultResolveAssetUrl,
  probeOllamaServer,
  type HttpFn,
  type SpawnFn,
} from './install-bootstrap.js';

function makeFakeChild(opts: { exitCode?: number; stdout?: string; err?: Error } = {}) {
  const emitter = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
  };
  emitter.stdout = new EventEmitter();
  emitter.stderr = new EventEmitter();
  setImmediate(() => {
    if (opts.err) {
      emitter.emit('error', opts.err);
      return;
    }
    if (opts.stdout) emitter.stdout.emit('data', Buffer.from(opts.stdout, 'utf8'));
    emitter.emit('close', opts.exitCode ?? 0);
  });
  return emitter;
}

function makeBytes(size: number): Buffer {
  return Buffer.alloc(size, 'x');
}

function makeHttpFn(opts: {
  ok?: boolean;
  status?: number;
  body?: Buffer;
}): HttpFn {
  return () => {
    const body = opts.body ?? makeBytes(4096);
    /* Readable.from([Buffer]) defaults to object mode. We need a real
       byte stream so pipe() into a fs WriteStream actually writes
       bytes and stat() sees the on-disk size. */
    return Promise.resolve({
      ok: opts.ok ?? true,
      status: opts.status ?? 200,
      contentLength: body.length,
      body: new Readable({
        read() {
          this.push(body);
          this.push(null);
        },
      }),
    });
  };
}

/* Pure helper for the unit-suite that doesn't poke the state machine. */
describe('defaultResolveAssetUrl', () => {
  it('returns the macOS zip on darwin', () => {
    expect(defaultResolveAssetUrl('darwin')).toContain('Ollama-darwin.zip');
  });
  it('returns the windows .exe on win32', () => {
    expect(defaultResolveAssetUrl('win32')).toContain('OllamaSetup.exe');
  });
  it('throws for unknown platforms', () => {
    expect(() => defaultResolveAssetUrl('freebsd' as NodeJS.Platform)).toThrow();
  });
});

/* The server probe's injected form for tests that are only about the local binary. */
const noServer = () => Promise.resolve(null);

describe('InstallBootstrap.detect canInstall (#6138)', () => {
  it.each([
    ['linux', false],
    ['darwin', true],
    ['win32', true],
  ] as const)('answers canInstall for %s', async (platform, canInstall) => {
    const boot = new InstallBootstrap({
      detectOllama: () => Promise.resolve(null),
      probeOllama: noServer,
      getPlatform: () => platform,
    });
    expect(await boot.detect()).toEqual({ installed: false, version: null, canInstall });
  });
});

describe('InstallBootstrap.detect', () => {
  it('returns installed=true with the version when `ollama -v` succeeds', async () => {
    const spawnFn = vi.fn().mockReturnValue(
      makeFakeChild({ stdout: 'ollama version 0.5.4\n', exitCode: 0 }),
    ) as unknown as SpawnFn;
    const boot = new InstallBootstrap({ spawnFn, probeOllama: noServer, getPlatform: () => 'darwin' });
    const r = await boot.detect();
    expect(r.installed).toBe(true);
    expect(r.version).toBe('ollama version 0.5.4');
  });

  it('returns installed=false when the spawn throws', async () => {
    const spawnFn = vi.fn().mockImplementation(() => {
      throw new Error('ENOENT');
    }) as unknown as SpawnFn;
    const boot = new InstallBootstrap({ spawnFn, probeOllama: noServer, getPlatform: () => 'darwin' });
    const r = await boot.detect();
    expect(r.installed).toBe(false);
    expect(r.version).toBeNull();
  });

  it('returns installed=false when the child exits non-zero', async () => {
    const spawnFn = vi
      .fn()
      .mockReturnValue(makeFakeChild({ exitCode: 1 })) as unknown as SpawnFn;
    const boot = new InstallBootstrap({ spawnFn, probeOllama: noServer, getPlatform: () => 'darwin' });
    const r = await boot.detect();
    expect(r.installed).toBe(false);
  });
});

/* Recorded from Ollama client 0.40.26 with no server answering: `ollama -v`
   still exits 0. */
const STOPPED_SERVER_OUTPUT =
  'Warning: could not connect to a running Ollama instance\nWarning: client version is 0.40.26\n';

describe('InstallBootstrap.detect on Linux asks the server only (#6138)', () => {
  const stoppedCli = () =>
    vi.fn(() => makeFakeChild({ stdout: STOPPED_SERVER_OUTPUT })) as unknown as SpawnFn;

  it('reports not installed while the server is stopped, though `ollama -v` exits 0', async () => {
    const boot = new InstallBootstrap({
      spawnFn: stoppedCli(),
      probeOllama: noServer,
      getPlatform: () => 'linux',
    });
    expect(await boot.detect()).toEqual({ installed: false, version: null, canInstall: false });
  });

  it('reports installed with the version the server gives', async () => {
    const boot = new InstallBootstrap({
      spawnFn: stoppedCli(),
      probeOllama: () => Promise.resolve('0.40.26'),
      getPlatform: () => 'linux',
    });
    expect(await boot.detect()).toEqual({ installed: true, version: '0.40.26', canInstall: false });
  });
});

describe('InstallBootstrap.detect on Windows and macOS with the server stopped (#6138)', () => {
  const boot = (platform: NodeJS.Platform, stdout: string) =>
    new InstallBootstrap({
      spawnFn: vi.fn(() => makeFakeChild({ stdout })) as unknown as SpawnFn,
      probeOllama: noServer,
      getPlatform: () => platform,
    });

  it.each(['darwin', 'win32'] as const)(
    'reports the client version, not the warning, on %s',
    async (platform) => {
      expect(await boot(platform, STOPPED_SERVER_OUTPUT).detect()).toEqual({
        installed: true,
        version: '0.40.26',
        canInstall: true,
      });
    },
  );

  it('leaves no carriage return on the version of CRLF output', async () => {
    const stdout = 'ollama version is 0.5.4\r\n\r\nWarning: client version is 0.40.26\r\n';
    expect((await boot('win32', `\r\n${stdout}`).detect()).version).toBe('ollama version is 0.5.4');
  });

  it('stays installed with no version when only a warning is printed', async () => {
    const stdout = 'Warning: could not connect to a running Ollama instance\n';
    expect(await boot('darwin', stdout).detect()).toEqual({
      installed: true,
      version: null,
      canInstall: true,
    });
  });
});

describe('InstallBootstrap.detect with no local binary (#433)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  /* The real probe logic over a fake fetch, so status and body handling are exercised. */
  function bootWithServer(fetchFn: typeof fetch) {
    return new InstallBootstrap({
      getPlatform: () => 'darwin',
      detectOllama: () => Promise.resolve(null),
      probeOllama: () => probeOllamaServer(fetchFn),
    });
  }
  const answering = (status: number, body: unknown) =>
    vi.fn(() => Promise.resolve(new Response(JSON.stringify(body), { status })));

  it('counts a reachable server as installed, with the version it reports', async () => {
    vi.stubEnv('OLLAMA_URL', 'http://ollama:11434/');
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const fetchFn = answering(200, { version: '0.9.1' });
    const r = await bootWithServer(fetchFn as unknown as typeof fetch).detect();
    expect(r).toEqual({ installed: true, version: '0.9.1', canInstall: true });
    expect(fetchFn).toHaveBeenCalledWith('http://ollama:11434/api/version', {
      signal: expect.any(AbortSignal),
    });
    expect(timeout).toHaveBeenCalledWith(2000);
  });

  it('reports not installed when the server is unreachable', async () => {
    const fetchFn = vi.fn(() => Promise.reject(new Error('ECONNREFUSED')));
    const r = await bootWithServer(fetchFn as unknown as typeof fetch).detect();
    expect(r).toEqual({ installed: false, version: null, canInstall: true });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('reports not installed for a 500 whose body has a valid version', async () => {
    const fetchFn = answering(500, { version: '0.9.1' });
    const r = await bootWithServer(fetchFn as unknown as typeof fetch).detect();
    expect(r).toEqual({ installed: false, version: null, canInstall: true });
  });

  it('reports not installed for a 200 without a version', async () => {
    const fetchFn = answering(200, { models: [] });
    const r = await bootWithServer(fetchFn as unknown as typeof fetch).detect();
    expect(r).toEqual({ installed: false, version: null, canInstall: true });
  });

  it('never probes the server when the local binary answers', async () => {
    const probeOllama = vi.fn(noServer);
    const boot = new InstallBootstrap({
      getPlatform: () => 'darwin',
      detectOllama: () => Promise.resolve('ollama version 0.5.4'),
      probeOllama,
    });
    expect(await boot.detect()).toEqual({
      installed: true,
      version: 'ollama version 0.5.4',
      canInstall: true,
    });
    expect(probeOllama).not.toHaveBeenCalled();
  });

  it('refuses the default probe under vitest instead of reading as not installed', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network'));
    const boot = new InstallBootstrap({ detectOllama: () => Promise.resolve(null) });
    await expect(boot.detect()).rejects.toThrow(/real server probe refused under vitest/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('InstallBootstrap.start — state machine', () => {
  let downloadDir: string;
  beforeEach(() => {
    downloadDir = mkdtempSync(join(tmpdir(), 'ollama-install-test-'));
  });

  it('short-circuits to "installed" when ollama is already on PATH', async () => {
    const detect = vi.fn().mockResolvedValue('ollama version 0.5.4');
    const httpFn = vi.fn() as unknown as HttpFn;
    const boot = new InstallBootstrap({
      detectOllama: detect,
      httpFn,
      downloadDir,
    });
    const job = boot.start();
    /* run() is async — give it a tick to complete the short-circuit. */
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    const finalJob = boot.getJob(job.id);
    expect(finalJob?.status).toBe('installed');
    /* No network roundtrip — we short-circuited. */
    expect(httpFn).not.toHaveBeenCalled();
  });

  it('walks detecting → downloading → installing → installed on darwin', async () => {
    /* First detect call (in run): returns null = not installed.
       Second detect call (post-install): returns the version. */
    const detect = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce('ollama version 0.5.4');
    const httpFn = makeHttpFn({ ok: true, body: makeBytes(8 * 1024) });
    const spawnFn = vi.fn().mockImplementation(() =>
      makeFakeChild({ exitCode: 0 }),
    ) as unknown as SpawnFn;
    const boot = new InstallBootstrap({
      detectOllama: detect,
      httpFn,
      spawnFn,
      getPlatform: () => 'darwin',
      getArch: () => 'arm64',
      downloadDir,
    });
    const job = boot.start();
    expect(job.status).toBe('detecting');
    /* Bounded so a hung test fails loudly. */
    for (let i = 0; i < 200; i++) {
      await new Promise((r) => setTimeout(r, 5));
      const j = boot.getJob(job.id);
      if (j?.status === 'installed' || j?.status === 'error') break;
    }
    const finalJob = boot.getJob(job.id);
    expect(finalJob?.status).toBe('installed');
    expect(finalJob?.error).toBeNull();
    expect(detect).toHaveBeenCalledTimes(2);
    expect(spawnFn).toHaveBeenCalledWith(
      'unzip',
      ['-o', join(downloadDir, 'Ollama-darwin.zip'), '-d', '/Applications/'],
      { windowsHide: true },
    );
  });

  it('windows path stays in "installing" with manualInstallerPath set after download', async () => {
    const detect = vi.fn().mockResolvedValue(null);
    const httpFn = makeHttpFn({ ok: true, body: makeBytes(8 * 1024) });
    const spawnFn = vi.fn() as unknown as SpawnFn;
    const boot = new InstallBootstrap({
      detectOllama: detect,
      httpFn,
      spawnFn,
      getPlatform: () => 'win32',
      getArch: () => 'x64',
      downloadDir,
    });
    const job = boot.start();
    for (let i = 0; i < 200; i++) {
      await new Promise((r) => setTimeout(r, 5));
      const j = boot.getJob(job.id);
      if (j?.status === 'installing' && j.manualInstallerPath) break;
    }
    const finalJob = boot.getJob(job.id);
    expect(finalJob?.status).toBe('installing');
    expect(finalJob?.manualInstallerPath).toMatch(/OllamaSetup\.exe$/);
    /* We did NOT call spawn — Windows installer is GUI-only. */
    expect(spawnFn).not.toHaveBeenCalled();
    /* The downloaded bytes really landed on disk. */
    expect(readFileSync(finalJob!.manualInstallerPath!).length).toBeGreaterThanOrEqual(8 * 1024);
  });

  it('windows recheck promotes installing → installed when ollama appears on PATH', async () => {
    /* Stage the job in "installing" then flip the detector. */
    const detect = vi
      .fn()
      .mockResolvedValueOnce(null) // first call inside run()
      .mockResolvedValueOnce('ollama version 0.5.4'); // recheck call
    const httpFn = makeHttpFn({ body: makeBytes(8 * 1024) });
    const spawnFn = vi.fn() as unknown as SpawnFn;
    const boot = new InstallBootstrap({
      detectOllama: detect,
      httpFn,
      spawnFn,
      getPlatform: () => 'win32',
      getArch: () => 'x64',
      downloadDir,
    });
    const job = boot.start();
    for (let i = 0; i < 200; i++) {
      await new Promise((r) => setTimeout(r, 5));
      if (boot.getJob(job.id)?.status === 'installing') break;
    }
    const after = await boot.recheck(job.id);
    expect(after?.status).toBe('installed');
  });

  it('transitions to error when the download HTTP call fails', async () => {
    const detect = vi.fn().mockResolvedValue(null);
    const httpFn = makeHttpFn({ ok: false, status: 502 });
    const boot = new InstallBootstrap({
      detectOllama: detect,
      httpFn,
      getPlatform: () => 'darwin',
      downloadDir,
    });
    const job = boot.start();
    for (let i = 0; i < 200; i++) {
      await new Promise((r) => setTimeout(r, 5));
      if (boot.getJob(job.id)?.status === 'error') break;
    }
    const j = boot.getJob(job.id);
    expect(j?.status).toBe('error');
    expect(j?.error).toMatch(/502/);
  });

  it('transitions to error when the downloaded bytes are < 1KB (looks like an error page)', async () => {
    const detect = vi.fn().mockResolvedValue(null);
    const httpFn = makeHttpFn({ ok: true, body: makeBytes(100) });
    const boot = new InstallBootstrap({
      detectOllama: detect,
      httpFn,
      getPlatform: () => 'darwin',
      downloadDir,
    });
    const job = boot.start();
    for (let i = 0; i < 200; i++) {
      await new Promise((r) => setTimeout(r, 5));
      if (boot.getJob(job.id)?.status === 'error') break;
    }
    const j = boot.getJob(job.id);
    expect(j?.status).toBe('error');
    expect(j?.error).toMatch(/100 bytes/);
  });

  it('reports bytesReceived progressively while downloading', async () => {
    /* Use a 512 KB body so two progress ticks fire (256 KB threshold). */
    const httpFn = makeHttpFn({ body: makeBytes(512 * 1024) });
    const spawnFn = vi.fn().mockImplementation(() =>
      makeFakeChild({ exitCode: 0 }),
    ) as unknown as SpawnFn;
    const detectAfter = vi.fn().mockResolvedValue('ollama version 0.5.4');
    const boot = new InstallBootstrap({
      detectOllama: vi.fn().mockResolvedValueOnce(null).mockImplementation(detectAfter),
      httpFn,
      spawnFn,
      getPlatform: () => 'darwin',
      downloadDir,
    });
    const job = boot.start();
    for (let i = 0; i < 400; i++) {
      await new Promise((r) => setTimeout(r, 5));
      if (boot.getJob(job.id)?.status === 'installed') break;
    }
    const j = boot.getJob(job.id);
    expect(j?.bytesReceived).toBe(512 * 1024);
    expect(j?.bytesTotal).toBe(512 * 1024);
  });

  it('coalesces parallel start() calls — only one active job at a time', () => {
    const httpFn = vi.fn(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        contentLength: 4096,
        /* Never-resolving body keeps the job pinned in "downloading" */
        body: new Readable({ read() { /* idle */ } }),
      }),
    ) as unknown as HttpFn;
    const boot = new InstallBootstrap({
      detectOllama: () => Promise.resolve(null),
      httpFn,
      getPlatform: () => 'darwin',
      downloadDir,
    });
    const a = boot.start();
    const b = boot.start();
    expect(b.id).toBe(a.id);
  });
});

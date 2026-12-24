/* Plan 307 task 7 (#433) — installs ffmpeg inside a container, which ships
   without one. A pinned build is downloaded, checked, unpacked and put behind
   launchers in $HOME/bin (first on the app's PATH; see docker/entrypoint.sh).

   State machine:
     detecting → installing → installed
                     └─ error

   The network, the child processes and the home folder are all injectable, and
   the real defaults refuse to run under vitest (#3712). */

import { spawn as realSpawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { probeFfmpeg } from '../diagnostics/ffmpeg.js';
import { refuseUnderVitest } from '../system/refuse-under-vitest.js';
import { DEFAULT_CHILD_IDLE_TIMEOUT_MS, runChild } from '../tts/install-bootstrap-shared.js';
import { clearFfmpegCodecCache } from '../tts/mp3.js';

export interface FfmpegArchive {
  url: string;
  size: number;
  sha256: string;
}

/** Plan 307 L9. BtbN keeps month-end builds for about two years. */
export const FFMPEG_ARCHIVE: FfmpegArchive = {
  url:
    'https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-11-30-12-45/' +
    'ffmpeg-n8.1.3-1018-g945159fc5b-linux64-lgpl-shared-8.1.tar.xz',
  size: 48_784_172,
  sha256: '179ac9ed630bb93420b17fd21a4c790cf32e10e6a171ea40decff096d103f727',
};

/** The encoders the app's MP3, AAC and Opus exports use. */
const REQUIRED_ENCODERS = ['libmp3lame', 'aac', 'libopus'] as const;
const BINARIES = ['ffmpeg', 'ffprobe'] as const;

export type FfmpegInstallState = 'installed' | 'not-installed';

export type FfmpegInstallJobStatus = 'detecting' | 'installing' | 'installed' | 'error';

export interface FfmpegInstallJob {
  id: string;
  status: FfmpegInstallJobStatus;
  step: string | null;
  error: string | null;
  startedAt: number;
  updatedAt: number;
}

export type FfmpegSpawnFn = (
  cmd: string,
  args: readonly string[],
  opts?: { cwd?: string; windowsHide?: boolean; detached?: boolean },
) => ChildProcess;

export type FfmpegHttpFn = (
  url: string,
) => Promise<{ ok: boolean; status: number; body: NodeJS.ReadableStream | null }>;

export interface FfmpegInstallOptions {
  archive?: FfmpegArchive;
  httpFn?: FfmpegHttpFn;
  spawnFn?: FfmpegSpawnFn;
  /** The folder ffmpeg is installed under. Defaults to $HOME (/data in the image). */
  homeFn?: () => string | undefined;
  /** Whether a working ffmpeg and ffprobe are on PATH. */
  detectFn?: () => boolean | Promise<boolean>;
  /** Runs once ffmpeg is there, to drop answers cached while it was not. */
  onInstalled?: () => void;
  /** How long `tar` or a binary check may stay silent before it is killed. */
  childIdleTimeoutMs?: number;
}

async function defaultHttpFn(url: string): ReturnType<FfmpegHttpFn> {
  const res = await fetch(url, { redirect: 'follow' });
  return {
    ok: res.ok,
    status: res.status,
    body: res.body ? Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]) : null,
  };
}

function detectOnPath(): boolean {
  const probe = probeFfmpeg();
  return probe.ffmpeg && probe.ffprobe;
}

const shellQuote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;

/** ffmpeg's shared libraries are found through LD_LIBRARY_PATH, so a plain link
    to the binary does not work. */
async function writeLaunchers(into: string, ffmpegDir: string): Promise<void> {
  await mkdir(into, { recursive: true });
  for (const name of BINARIES) {
    const file = join(into, name);
    const script =
      '#!/bin/sh\n' +
      `LD_LIBRARY_PATH=${shellQuote(join(ffmpegDir, 'lib'))} ` +
      `exec ${shellQuote(join(ffmpegDir, 'bin', name))} "$@"\n`;
    /* Written aside and renamed: writing to `file` would follow a link there. */
    await writeFile(`${file}.tmp`, script);
    await chmod(`${file}.tmp`, 0o755);
    await rename(`${file}.tmp`, file);
  }
}

export class FfmpegInstallBootstrap {
  private jobs = new Map<string, FfmpegInstallJob>();
  private active: string | null = null;
  private nextId = 1;

  private readonly archive: FfmpegArchive;
  private readonly httpFn: FfmpegHttpFn;
  private readonly spawnFn: FfmpegSpawnFn;
  private readonly homeFn: () => string | undefined;
  private readonly detectFn: () => boolean | Promise<boolean>;
  private readonly onInstalled: () => void;
  private readonly childIdleTimeoutMs: number;

  constructor(opts: FfmpegInstallOptions = {}) {
    this.archive = opts.archive ?? FFMPEG_ARCHIVE;
    this.httpFn =
      opts.httpFn ??
      refuseUnderVitest(
        defaultHttpFn,
        'FfmpegInstallBootstrap: real download refused under vitest (#3712); inject httpFn',
      );
    this.spawnFn =
      opts.spawnFn ??
      refuseUnderVitest(
        realSpawn as unknown as FfmpegSpawnFn,
        'FfmpegInstallBootstrap: real spawn refused under vitest (#3712); inject spawnFn',
      );
    this.homeFn = opts.homeFn ?? (() => process.env.HOME);
    this.detectFn =
      opts.detectFn ??
      refuseUnderVitest(
        detectOnPath,
        'FfmpegInstallBootstrap: real ffmpeg probe refused under vitest (#3712); inject detectFn',
      );
    this.onInstalled = opts.onInstalled ?? clearFfmpegCodecCache;
    this.childIdleTimeoutMs = opts.childIdleTimeoutMs ?? DEFAULT_CHILD_IDLE_TIMEOUT_MS;
  }

  async detect(): Promise<{ state: FfmpegInstallState; installed: boolean }> {
    const installed = await this.detectFn();
    return { state: installed ? 'installed' : 'not-installed', installed };
  }

  getJob(id: string): FfmpegInstallJob | null {
    return this.jobs.get(id) ?? null;
  }

  /** Kick off (or return the in-flight) install job. The caller polls it. */
  start(): FfmpegInstallJob {
    const existing = this.active ? this.jobs.get(this.active) : undefined;
    if (existing && existing.status !== 'installed' && existing.status !== 'error') {
      return existing;
    }
    const id = String(this.nextId++);
    const job: FfmpegInstallJob = {
      id,
      status: 'detecting',
      step: null,
      error: null,
      startedAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.jobs.set(id, job);
    this.active = id;
    void this.run(job).catch((err) => {
      this.update(job, {
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
      });
    });
    return job;
  }

  private async run(job: FfmpegInstallJob): Promise<void> {
    if (await this.detectFn()) {
      /* It may have been put there by hand since the codec answer was cached. */
      this.onInstalled();
      this.update(job, { status: 'installed', step: 'Already installed.' });
      return;
    }
    const home = this.homeFn();
    if (!home) throw new Error('HOME is not set, so there is nowhere to install ffmpeg.');

    this.update(job, { status: 'installing', step: 'Downloading ffmpeg…' });
    try {
      await this.install(job, home);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      throw new Error(
        `${why} You can instead put any Linux ffmpeg 6 or newer (ffmpeg and ffprobe) in ` +
          `${join(home, 'bin')}.`,
      );
    }
    this.update(job, { status: 'installed', step: 'Done. ffmpeg installed.' });
  }

  private async install(job: FfmpegInstallJob, home: string): Promise<void> {
    const installDir = join(home, 'ffmpeg');
    const partial = `${installDir}.partial`;
    const archive = join(partial, 'ffmpeg.tar.xz');

    await rm(partial, { recursive: true, force: true });
    await mkdir(partial, { recursive: true });
    await this.download(job, archive);

    this.update(job, { step: 'Unpacking ffmpeg…' });
    await this.child('tar', ['-xJf', archive, '-C', partial, '--strip-components=1'], partial);
    await rm(archive, { force: true });

    this.update(job, { step: 'Checking ffmpeg…' });
    const staging = join(partial, 'launchers');
    await writeLaunchers(staging, partial);
    await this.child(join(staging, 'ffmpeg'), ['-version'], partial);
    await this.child(join(staging, 'ffprobe'), ['-version'], partial);
    const encoders = await this.child(
      join(staging, 'ffmpeg'),
      ['-hide_banner', '-encoders'],
      partial,
    );
    const missing = REQUIRED_ENCODERS.filter(
      (name) => !new RegExp(`^\\s*A\\S*\\s+${name}\\s`, 'm').test(encoders),
    );
    if (missing.length > 0) {
      throw new Error(`The downloaded ffmpeg has no ${missing.join(', ')} encoder.`);
    }
    await rm(staging, { recursive: true, force: true });

    await rm(installDir, { recursive: true, force: true });
    await rename(partial, installDir);
    await writeLaunchers(join(home, 'bin'), installDir);
    this.onInstalled();

    if (!(await this.detectFn())) {
      throw new Error(`ffmpeg was installed, but it is not found on PATH. Add ${join(home, 'bin')} to PATH.`);
    }
  }

  /** Download to `dest`, and refuse anything but the pinned bytes. */
  private async download(job: FfmpegInstallJob, dest: string): Promise<void> {
    const { url, size, sha256 } = this.archive;
    const hash = createHash('sha256');
    let received = 0;
    try {
      const res = await this.httpFn(url);
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      const meter = new Transform({
        transform: (chunk: Buffer, _enc, done) => {
          received += chunk.length;
          if (received > size) return done(new Error(`more than the expected ${size} bytes`));
          hash.update(chunk);
          this.update(job, {
            step: `Downloading ffmpeg… ${Math.floor((received / size) * 100)}%`,
          });
          done(null, chunk);
        },
      });
      await pipeline(res.body, meter, createWriteStream(dest));
    } catch (err) {
      throw new Error(`Downloading ffmpeg failed: ${err instanceof Error ? err.message : String(err)}.`);
    }
    if (received !== size) {
      throw new Error(`Downloading ffmpeg failed: got ${received} bytes, expected ${size}.`);
    }
    if (hash.digest('hex') !== sha256) {
      throw new Error('The downloaded ffmpeg has the wrong checksum, so it was not unpacked.');
    }
  }

  /** Run one child to the end and return what it printed. */
  private async child(cmd: string, args: readonly string[], cwd: string): Promise<string> {
    let out = '';
    await runChild(
      this.spawnFn,
      cwd,
      cmd,
      args,
      {
        onStdoutChunk: (chunk) => {
          out += chunk;
        },
        failure: (code, detail) => `${cmd} exited with code ${code}.${detail ? ` ${detail}` : ''}`,
      },
      {
        engineLabel: 'install-ffmpeg',
        childIdleTimeoutMs: this.childIdleTimeoutMs,
        downloadsResume: false,
      },
    );
    return out;
  }

  private update(job: FfmpegInstallJob, patch: Partial<FfmpegInstallJob>): void {
    Object.assign(job, patch);
    job.updatedAt = Date.now();
  }
}

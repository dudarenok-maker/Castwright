/* #1366 — shutdown()'s teardown sequence (releaseSidecarOwnership,
   sidecarSupervisor.stop(), mdnsResponderHandle.kill(),
   portForwarderHandle.close(), allowSleep()) had zero automated coverage:
   a code-review pass on #1365 caught that allowSleep() had been added to
   shutdown() by hand with no test locking the call in. `runShutdownSequence`
   is the extracted, injectable-dependency equivalent (mirrors
   resolveUpgradePaths in upgrade/paths.ts) — this pins every call firing
   exactly once, in order, without index.ts binding a real port (the
   isMainModule guard at the bottom of index.ts keeps `main()` from running
   merely because this test imports the module). */

import { setAfterRuntimeInstalled } from './tts/venv-bootstrap.js';
import { registerWhisperInstall, WhisperInstallBootstrap } from './tts/whisper-install-bootstrap.js';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  readServerOwner,
  serverOwnerPath,
  writeServerOwner,
} from '../../scripts/lib/server-owner.mjs';
import { listenWithAutoRebind, type RebindServer } from './crash-logging.js';
import {
  createSidecarSupervisor,
  registerActiveSupervisor,
} from './tts/sidecar-supervisor.js';
import {
  isBootInRuntime,
  registerVenvBootstrap,
  VenvBootstrap,
} from './tts/venv-bootstrap.js';
import { KokoroInstallBootstrap } from './tts/kokoro-install-bootstrap.js';
import { runtimeState } from './diagnostics/venv.js';
import { needsPythonRebuild } from './tts/runtime-rebuild.js';
import { PARKED_RUNTIME_MISSING } from './tts/sidecar-supervisor.js';
import { EventEmitter } from 'node:events';
import { mkdirSync } from 'node:fs';

/* #3174 (G4) — bootWarmUserSettings() calls the real (module-level)
   readUserSettings import, so forcing its malformed-file throw needs the
   whole module mocked (node:fs's own writeFileSync-style spy trick doesn't
   apply here — this is a plain named export). Same pass-through-delegate
   convention as server/src/tts/restart-breadcrumb.test.ts. */
let readUserSettingsShouldThrow = false;
vi.mock('./workspace/user-settings.js', async () => {
  const actual = await vi.importActual<typeof import('./workspace/user-settings.js')>(
    './workspace/user-settings.js',
  );
  return {
    ...actual,
    readUserSettings: async (...args: Parameters<typeof actual.readUserSettings>) => {
      if (readUserSettingsShouldThrow) {
        throw new Error('simulated malformed user-settings.json (JSON.parse failure)');
      }
      return actual.readUserSettings(...args);
    },
  };
});

import {
  runShutdownSequence,
  bootWarmUserSettings,
  bootStartSidecarSupervisor,
  bootStartSidecarAfterCoquiExtras,
  bootParkWithoutRuntime,
  bootParkForPythonRebuild,
  bootRepairDuplicateBookIds,
  bootWarnWorkspaceOverride,
  publishServerOwnerMarker,
  bootUpdateRuntime,
  afterRuntimeUpdate,
  type ShutdownDeps,
} from './index.js';
import { _resetDetectedVendorForTests } from './tts/runtime-rebuild.js';
import { resolveRequired } from '../tts-sidecar/scripts/venv-migration.mjs';
// @ts-expect-error — standalone install script ships no .d.ts
import * as accelerator from '../tts-sidecar/scripts/accelerator-profile.mjs';

function makeDeps(overrides: Partial<ShutdownDeps> = {}): {
  deps: ShutdownDeps;
  calls: string[];
} {
  const calls: string[] = [];
  const deps: ShutdownDeps = {
    releaseServerOwner: vi.fn(() => {
      calls.push('releaseServerOwner');
    }),
    boundPort: 8443,
    releaseSidecarOwnership: vi.fn(() => {
      calls.push('releaseSidecarOwnership');
    }),
    allowSleep: vi.fn(() => {
      calls.push('allowSleep');
    }),
    runDir: '/fake/.run',
    sidecarSupervisor: {
      stop: vi.fn(async () => {
        calls.push('sidecarSupervisor.stop');
      }),
    },
    mdnsResponderHandle: {
      kill: vi.fn(async () => {
        calls.push('mdnsResponderHandle.kill');
      }),
    },
    portForwarderHandle: {
      close: vi.fn(async () => {
        calls.push('portForwarderHandle.close');
      }),
    },
    killInstallChildren: vi.fn(async () => {}),
    ...overrides,
  };
  return { deps, calls };
}

describe('runShutdownSequence (#1366)', () => {
  it('calls every teardown dependency exactly once', async () => {
    const { deps } = makeDeps();
    await runShutdownSequence(deps);

    expect(deps.releaseServerOwner).toHaveBeenCalledTimes(1);
    expect(deps.releaseSidecarOwnership).toHaveBeenCalledTimes(1);
    expect(deps.allowSleep).toHaveBeenCalledTimes(1);
    expect(deps.sidecarSupervisor!.stop).toHaveBeenCalledTimes(1);
    expect(deps.mdnsResponderHandle!.kill).toHaveBeenCalledTimes(1);
    expect(deps.portForwarderHandle!.close).toHaveBeenCalledTimes(1);
  });

  it('reaps the install/probe children runChild still has running (#4961 N1)', async () => {
    const { deps } = makeDeps();
    await runShutdownSequence(deps);
    expect(deps.killInstallChildren).toHaveBeenCalledTimes(1);
  });

  it('passes runDir through to releaseSidecarOwnership', async () => {
    const { deps } = makeDeps({ runDir: '/some/other/.run' });
    await runShutdownSequence(deps);

    expect(deps.releaseSidecarOwnership).toHaveBeenCalledWith('/some/other/.run');
  });

  it('releases the owner marker for the bound port from runDir (#3264)', async () => {
    const { deps } = makeDeps({ runDir: '/some/other/.run', boundPort: 8445 });
    await runShutdownSequence(deps);

    expect(deps.releaseServerOwner).toHaveBeenCalledWith('/some/other/.run', 8445);
  });

  it('skips the owner-marker release when the server never listened, and still runs every other teardown (#3264)', async () => {
    const { deps, calls } = makeDeps({ boundPort: null });
    await runShutdownSequence(deps);

    expect(deps.releaseServerOwner).not.toHaveBeenCalled();
    expect(calls).toEqual([
      'releaseSidecarOwnership',
      'allowSleep',
      'sidecarSupervisor.stop',
      'mdnsResponderHandle.kill',
      'portForwarderHandle.close',
    ]);
  });

  it('releases the owner marker and sidecar ownership and drops the sleep lock before reaping the sidecar/mDNS/port-forwarder handles', async () => {
    const { deps, calls } = makeDeps();
    await runShutdownSequence(deps);

    // The two releases and allowSleep are synchronous and must run, in order,
    // before the async reap/kill/close calls are even invoked.
    expect(calls.slice(0, 3)).toEqual([
      'releaseServerOwner',
      'releaseSidecarOwnership',
      'allowSleep',
    ]);
    // The remaining three (sidecar reap, mDNS kill, port-forwarder close) are
    // invoked in this order and all awaited via Promise.all before resolving.
    expect(calls.slice(3)).toEqual([
      'sidecarSupervisor.stop',
      'mdnsResponderHandle.kill',
      'portForwarderHandle.close',
    ]);
  });

  it('tolerates null sidecarSupervisor/mdnsResponderHandle/portForwarderHandle (never spawned, e.g. autoStart off / non-LAN boot)', async () => {
    const { deps } = makeDeps({
      sidecarSupervisor: null,
      mdnsResponderHandle: null,
      portForwarderHandle: null,
    });

    await expect(runShutdownSequence(deps)).resolves.toBeUndefined();
    expect(deps.releaseSidecarOwnership).toHaveBeenCalledTimes(1);
    expect(deps.allowSleep).toHaveBeenCalledTimes(1);
  });

  it('resolves only after all three async teardown calls settle', async () => {
    let sidecarResolved = false;
    let mdnsResolved = false;
    let forwarderResolved = false;
    const { deps } = makeDeps({
      sidecarSupervisor: {
        stop: () =>
          new Promise((res) =>
            setTimeout(() => {
              sidecarResolved = true;
              res();
            }, 5),
          ),
      },
      mdnsResponderHandle: {
        kill: () =>
          new Promise((res) =>
            setTimeout(() => {
              mdnsResolved = true;
              res();
            }, 1),
          ),
      },
      portForwarderHandle: {
        close: () =>
          new Promise((res) =>
            setTimeout(() => {
              forwarderResolved = true;
              res();
            }, 1),
          ),
      },
    });

    await runShutdownSequence(deps);

    expect(sidecarResolved).toBe(true);
    expect(mdnsResolved).toBe(true);
    expect(forwarderResolved).toBe(true);
  });
});

describe('server owner marker (#3264)', () => {
  const roots: string[] = [];
  const tempDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'index-owner-'));
    roots.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  /** A server whose `busyPort` is taken: binding it fails with EADDRINUSE. */
  function serverWithBusyPort(busyPort: number): RebindServer {
    let onError: (err: NodeJS.ErrnoException) => void = () => {};
    let onListening: () => void = () => {};
    let port = 0;
    return {
      on: (_event, cb) => {
        onError = cb;
      },
      once: (_event, cb) => {
        onListening = cb;
      },
      listen: (requested) => {
        port = requested;
        if (requested === busyPort) {
          onError(Object.assign(new Error('in use'), { code: 'EADDRINUSE' }));
        } else {
          onListening();
        }
      },
      address: () => ({ port, address: '127.0.0.1', family: 'IPv4' }),
    };
  }

  it('after an auto-rebind, marks the port actually bound and not the requested one', () => {
    const runDir = tempDir();

    listenWithAutoRebind(serverWithBusyPort(8080), {
      startPort: 8080,
      autoRebind: true,
      onLog: () => {},
      onListening: (port) => publishServerOwnerMarker({ runDir, port, https: true }),
    });

    expect(readServerOwner(runDir, 8081)).toMatchObject({
      pid: process.pid,
      port: 8081,
      https: true,
    });
    expect(existsSync(serverOwnerPath(runDir, 8080))).toBe(false);
  });

  it('reaps the markers of dead servers as it publishes its own', () => {
    const runDir = tempDir();
    // Above every platform's pid range, so no live process can hold it.
    writeServerOwner({ runDir, port: 8090, https: false, pid: 2 ** 31 - 1 });

    publishServerOwnerMarker({ runDir, port: 8080, https: false });

    expect(existsSync(serverOwnerPath(runDir, 8090))).toBe(false);
    expect(existsSync(serverOwnerPath(runDir, 8080))).toBe(true);
  });

  it('a failed write logs one line and never throws', () => {
    // A run dir that is really a file: it can be neither created nor written into.
    const runDir = join(tempDir(), 'not-a-dir');
    writeFileSync(runDir, '');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(() => publishServerOwnerMarker({ runDir, port: 8080, https: false })).not.toThrow();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0][0]).toContain(
        '[server] could not write the owner marker for port 8080',
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  /* listenerCallback is local to main(), which cannot run here (it binds a port),
     so pin its wiring in the source. */
  const source = readFileSync(fileURLToPath(new URL('./index.ts', import.meta.url)), 'utf8');
  const between = (from: string, to: string): string => {
    const start = source.indexOf(from);
    const end = source.indexOf(to, start);
    expect(start, `${from} not found in index.ts`).toBeGreaterThan(-1);
    expect(end, `${to} not found after ${from}`).toBeGreaterThan(start);
    return source.slice(start, end);
  };

  it('listenerCallback publishes and remembers the port it was handed, only after enforceSingleSidecarOwner could have exited and before the slow boot work', () => {
    const publish = /publishServerOwnerMarker\(\{\s*runDir,\s*port: listenPort,\s*https: lanHttps,?\s*\}\)/;
    const beforeEnforce = between(
      'const listenerCallback = (listenPort: number)',
      'enforceSingleSidecarOwner(',
    );
    const afterEnforce = between(
      'enforceSingleSidecarOwner({ runDir });',
      'sidecarSupervisor = createSidecarSupervisor(',
    );

    // A marker published ahead of the exit would announce a server that is dying.
    expect(beforeEnforce).not.toMatch(publish);
    expect(afterEnforce).toMatch(publish);
    expect(afterEnforce).toContain('ownerMarkerPort = listenPort;');
  });

  it('shutdown() releases the marker of the remembered port', () => {
    const shutdownBody = between('function shutdown(signal', 'isDirectlyInvoked(import.meta.url)');

    expect(shutdownBody).toMatch(/releaseServerOwner,/);
    expect(shutdownBody).toContain('boundPort: ownerMarkerPort,');
  });
});

describe('bootWarmUserSettings (#3174 G4)', () => {
  afterEach(() => {
    readUserSettingsShouldThrow = false;
  });

  it('a malformed user-settings.json is contained: no unhandled rejection, logged loudly, resolves', async () => {
    readUserSettingsShouldThrow = true;
    let unhandledRejection: unknown = null;
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejection = reason;
    };
    process.on('unhandledRejection', onUnhandledRejection);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      // Detached the same way the real boot call site uses it
      // (`void bootWarmUserSettings()`) — a throw escaping as a rejection
      // here, rather than being caught inside the function, would surface
      // only as a process-level unhandledRejection.
      void bootWarmUserSettings();
      await new Promise((r) => setTimeout(r, 0));

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('user-settings.json could not be read at boot'),
        expect.any(Error),
      );
      expect(unhandledRejection).toBeNull();
    } finally {
      process.removeListener('unhandledRejection', onUnhandledRejection);
      errorSpy.mockRestore();
    }
  });

  it('the control: a readable user-settings.json resolves quietly, with no error logged', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(bootWarmUserSettings()).resolves.toBeUndefined();
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe('bootRepairDuplicateBookIds (#3713)', () => {
  const repairRecord = {
    previousBookId: 'a__s__t',
    newBookId: 'a__s__t-2',
    keptFolder: 'A/S/T2',
    reassignedFolder: 'A/S/T',
  };

  it('a repair that resolves [] logs nothing', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await bootRepairDuplicateBookIds(async () => []);
      expect(logSpy).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it('a repair that resolves one record logs the count line', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await bootRepairDuplicateBookIds(async () => [repairRecord]);
      expect(logSpy).toHaveBeenCalledWith(
        '[duplicate-bookid] gave 1 book(s) a fresh id on startup (see the lines above).',
      );
    } finally {
      logSpy.mockRestore();
    }
  });

  it('a repair that rejects is swallowed and warned, never rethrown', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(
        bootRepairDuplicateBookIds(async () => {
          throw new Error('simulated repair failure');
        }),
      ).resolves.toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(
        '[duplicate-bookid] startup repair failed',
        expect.any(Error),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('bootWarnWorkspaceOverride (#2347)', () => {
  it('warns with the collision text, [server]-prefixed', () => {
    const warn = vi.fn();
    bootWarnWorkspaceOverride('the saved folder is in use', warn);
    expect(warn).toHaveBeenCalledWith('[server] the saved folder is in use');
  });

  it('stays silent when there is no collision', () => {
    const warn = vi.fn();
    bootWarnWorkspaceOverride(null, warn);
    expect(warn).not.toHaveBeenCalled();
  });

  it('main() calls it once the workspace root is logged, so deleting the call goes red', () => {
    const source = readFileSync(fileURLToPath(new URL('./index.ts', import.meta.url)), 'utf8');
    const logged = source.indexOf('[server] workspace root: ');
    const wired = source.indexOf('bootWarnWorkspaceOverride();');
    expect(logged, 'workspace root log not found').toBeGreaterThan(-1);
    expect(wired, 'main() must call bootWarnWorkspaceOverride()').toBeGreaterThan(logged);
  });
});

describe('main() removes the leftover Qwen package record (#1228)', () => {
  it('calls it after the ORT marker, so deleting the call goes red', () => {
    const source = readFileSync(fileURLToPath(new URL('./index.ts', import.meta.url)), 'utf8');
    /* From the marker call on: bootUpdateRuntime's own call comes earlier in the file. */
    const marker = source.indexOf('ensureOrtMarker(');
    expect(marker, 'ensureOrtMarker( not found').toBeGreaterThan(-1);
    expect(source.indexOf('removeStaleQwenDist(', marker)).toBeGreaterThan(marker);
  });
});

describe('main() boot order (#3713, PR #4004)', () => {
  /* main() cannot run here (it binds a port), so pin the order in its source: the
     sweep rewrites state.json, so it must follow the upgrade coordinator's backup,
     precede listen, and precede the fire-and-forget fsck that reads state.json. */
  const source = readFileSync(fileURLToPath(new URL('./index.ts', import.meta.url)), 'utf8');
  const at = (needle: string): number => {
    const i = source.indexOf(needle);
    expect(i, `${needle} not found in index.ts`).toBeGreaterThan(-1);
    return i;
  };

  it('runs the duplicate-bookId sweep after the upgrade coordinator and before listen', () => {
    const coordinator = at('await runUpgradeCoordinator(');
    const sweep = at('await bootRepairDuplicateBookIds();');
    const listen = at('listenWithAutoRebind(server, {');
    expect(coordinator).toBeLessThan(sweep);
    expect(sweep).toBeLessThan(listen);
  });

  it('re-reads the persisted repaired-id gate before the sweep runs (pass 3: the gate outlives the process)', () => {
    expect(at('await loadRepairedBookGate();')).toBeLessThan(at('const repaired = await repair();'));
  });

  it('starts the fsck only after the sweep, so the two never touch a state.json together', () => {
    expect(at('await bootRepairDuplicateBookIds();')).toBeLessThan(at('void fsckAllBooks()'));
  });

  it('starts the restructure edits journal replay only after the sweep (#4227)', () => {
    expect(at('await bootRepairDuplicateBookIds();')).toBeLessThan(at('void replayAllRestructureEditsJournals()'));
  });
});

describe('main() starts the sidecar through the Coqui extras check (#4961 M2)', () => {
  /* main() cannot run here, so pin the wiring in its source: the tests below call
     bootStartSidecarAfterCoquiExtras directly, so reverting main() to the bare
     supervisor start would otherwise leave every one of them green. */
  const source = readFileSync(fileURLToPath(new URL('./index.ts', import.meta.url)), 'utf8');

  it('starts the supervisor via bootStartSidecarAfterCoquiExtras, never the bare start', () => {
    const wired = source.indexOf('void bootStartSidecarAfterCoquiExtras(sidecarSupervisor');
    expect(wired, 'main() must call bootStartSidecarAfterCoquiExtras').toBeGreaterThan(-1);
    expect(source).not.toContain('void bootStartSidecarSupervisor(');
    expect(wired).toBeLessThan(source.indexOf('registerActiveSupervisor(sidecarSupervisor)'));
  });

  it('hands the check the repo root and the resolved autoStart preference', () => {
    const wired = source.indexOf('void bootStartSidecarAfterCoquiExtras(sidecarSupervisor');
    const block = source.slice(wired, source.indexOf('registerActiveSupervisor(sidecarSupervisor)'));
    expect(block).toContain('ensureCoquiTextSplitPackages(');
    expect(block).toContain('repoRoot: bootRepoRoot');
    expect(block).toContain('autoStart: getResolvedAutoStartSidecar()');
  });
});

describe('bootStartSidecarAfterCoquiExtras (#4961)', () => {
  it('runs the extras check BEFORE the sidecar supervisor starts', async () => {
    const order: string[] = [];
    const supervisor = { start: vi.fn(async () => void order.push('start')) };
    await bootStartSidecarAfterCoquiExtras(supervisor, async () => {
      order.push('ensure');
    });
    expect(order).toEqual(['ensure', 'start']);
  });

  it('a throwing extras check still starts the sidecar (Coqui keeps working as today)', async () => {
    const supervisor = { start: vi.fn(async () => {}) };
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await bootStartSidecarAfterCoquiExtras(supervisor, async () => {
        throw new Error('probe blew up');
      });
      expect(supervisor.start).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('bootStartSidecarAfterCoquiExtras during shutdown (#4961 N6)', () => {
  it('does not start the supervisor when shutdown began while the install ran', async () => {
    let down = false;
    const supervisor = { start: vi.fn(async () => {}) };
    await bootStartSidecarAfterCoquiExtras(
      supervisor,
      async () => {
        down = true; // the reaper killed the install; ensure resolved 'failed'
      },
      () => down,
    );
    expect(supervisor.start).not.toHaveBeenCalled();
  });

  it('still starts the supervisor when no shutdown has begun', async () => {
    const supervisor = { start: vi.fn(async () => {}) };
    await bootStartSidecarAfterCoquiExtras(supervisor, async () => {}, () => false);
    expect(supervisor.start).toHaveBeenCalledTimes(1);
  });

  it('main() hands it the shuttingDown latch that shutdown() sets', () => {
    const source = readFileSync(fileURLToPath(new URL('./index.ts', import.meta.url)), 'utf8');
    const wired = source.indexOf('void bootStartSidecarAfterCoquiExtras(sidecarSupervisor');
    const block = source.slice(wired, source.indexOf('registerActiveSupervisor(sidecarSupervisor)'));
    expect(block).toContain('isShuttingDown: () => shuttingDown');
    expect(block).toMatch(/\),\s*\(\) => shuttingDown,?\s*\);/);
  });
});

describe('bootStartSidecarSupervisor (#3174 G4)', () => {
  it('a supervisor.start() rejection is contained: no unhandled rejection, logged loudly, resolves', async () => {
    const supervisor = {
      start: vi.fn(async () => {
        throw new Error('simulated spawnOnce/buildOpts failure');
      }),
    };
    let unhandledRejection: unknown = null;
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejection = reason;
    };
    process.on('unhandledRejection', onUnhandledRejection);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      // Detached the same way the real boot call site uses it
      // (`void bootStartSidecarSupervisor(sidecarSupervisor)`).
      void bootStartSidecarSupervisor(supervisor);
      await new Promise((r) => setTimeout(r, 0));

      expect(supervisor.start).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith('[sidecar] supervisor failed to start', expect.any(Error));
      expect(unhandledRejection).toBeNull();
    } finally {
      process.removeListener('unhandledRejection', onUnhandledRejection);
      errorSpy.mockRestore();
    }
  });

  it('the control: a successful start() resolves quietly, with no error logged', async () => {
    const supervisor = { start: vi.fn(async () => {}) };
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(bootStartSidecarSupervisor(supervisor)).resolves.toBeUndefined();
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe('shutdown() wiring of the install-children reaper (#4961 N1)', () => {
  /* shutdown() builds its deps inline and cannot run here, so pin that it hands
     runShutdownSequence the real reaper, not a stub. */
  it('passes killLiveInstallChildren as killInstallChildren', () => {
    const source = readFileSync(fileURLToPath(new URL('./index.ts', import.meta.url)), 'utf8');
    expect(source).toMatch(/killInstallChildren:\s*\(\)\s*=>\s*killLiveInstallChildren\(\)/);
  });
});

describe('boot parks the voice engine until its runtime is complete (#433)', () => {
  const REASON = 'The voice engine runtime is not installed yet.';

  it.each(['absent', 'unfinished'] as const)('parks on a %s runtime, with one log line', (state) => {
    const park = vi.fn();
    const log = vi.fn();
    bootParkWithoutRuntime({ park }, state, log);
    expect(park).toHaveBeenCalledWith(REASON);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('does not park a complete runtime', () => {
    const park = vi.fn();
    const log = vi.fn();
    bootParkWithoutRuntime({ park }, 'complete', log);
    expect(park).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it('skips the Coqui extras pip run while parked, and still calls start()', async () => {
    const order: string[] = [];
    const supervisor = {
      start: vi.fn(async () => void order.push('start')),
      parked: () => REASON,
    };
    await bootStartSidecarAfterCoquiExtras(supervisor, async () => void order.push('ensure'));
    expect(order).toEqual(['start']);
  });

  it('main() parks before the first start', () => {
    const source = readFileSync(fileURLToPath(new URL('./index.ts', import.meta.url)), 'utf8');
    const park = source.indexOf('bootParkWithoutRuntime(sidecarSupervisor, runtimeState(bootRepoRoot))');
    expect(park).toBeGreaterThan(-1);
    expect(park).toBeLessThan(
      source.indexOf('void bootStartSidecarAfterCoquiExtras(sidecarSupervisor'),
    );
  });

  it('empty runtime: boot, install, and a Kokoro install is accepted straight afterwards', async () => {
    vi.stubEnv('SIDECAR_VENV_DIR', undefined);
    vi.stubEnv('CASTWRIGHT_CONTAINER', undefined);
    const root = mkdtempSync(join(tmpdir(), 'park-e2e-'));
    const fakeChild = () => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
      });
      queueMicrotask(() => child.emit('close', 0));
      return child as never;
    };
    const spawnSidecarFn = vi.fn(async (opts: { onExit?: (c: number, s: null) => void }) => ({
      pid: 1,
      child: {} as never,
      kill: async () => opts.onExit?.(0, null),
    }));
    const supervisor = createSidecarSupervisor({
      buildOpts: async () => ({
        autoStart: true,
        modelKey: 'kokoro-v1' as never,
        repoRoot: root,
      }),
      spawnFn: spawnSidecarFn,
      log: () => {},
      warn: () => {},
    });
    try {
      bootParkWithoutRuntime(supervisor, runtimeState(root), () => {});
      await bootStartSidecarAfterCoquiExtras(supervisor, async () => {});
      registerActiveSupervisor(supervisor);
      expect(spawnSidecarFn).not.toHaveBeenCalled();

      const venv = new VenvBootstrap({
        repoRoot: root,
        findPythonFn: () => ({ cmd: 'python3.12', args: [] }),
        spawnFn: () => {
          const dir = join(root, 'server', 'tts-sidecar', '.venv');
          mkdirSync(join(dir, 'bin'), { recursive: true });
          writeFileSync(join(dir, 'bin', 'python'), '');
          writeFileSync(join(dir, '.venv-stamp.json'), '{}');
          return fakeChild();
        },
      });
      const venvJob = venv.start();
      await vi.waitFor(() => expect(venv.getJob(venvJob.id)?.status).toBe('installed'));

      let kokoroInstalled = false;
      const kokoro = new KokoroInstallBootstrap({
        repoRoot: root,
        detectFn: () => kokoroInstalled,
        spawnFn: () => {
          kokoroInstalled = true;
          return fakeChild();
        },
        verifyImportFn: async () => {},
        restoreOrtFn: async () => ({ status: 'skipped' }) as never,
        generationActiveFn: () => false,
      });
      const kokoroJob = kokoro.start();
      await vi.waitFor(() =>
        expect(['installed', 'error']).toContain(kokoro.getJob(kokoroJob.id)?.status),
      );
      expect(kokoro.getJob(kokoroJob.id)?.error).toBeNull();
      expect(kokoro.getJob(kokoroJob.id)?.status).toBe('installed');
    } finally {
      registerActiveSupervisor(null);
      await supervisor.stop();
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

/* #433 — with auto-start off nothing is spawned, so there is nothing to park: a
   parked engine would hold the queue for an engine the user runs themselves. */
describe('boot and auto-start (#433)', () => {
  function makeSupervisor() {
    return createSidecarSupervisor({
      buildOpts: async () => ({ autoStart: false, modelKey: 'kokoro-v1' as never, repoRoot: '/r' }),
      spawnFn: async () => null,
      log: () => {},
      warn: () => {},
    });
  }
  afterEach(() => vi.unstubAllEnvs());

  it('auto-start off and no runtime: boot leaves the engine unparked and the queue free', async () => {
    vi.stubEnv('DISABLE_AUTOSTART_SIDECAR', '1');
    const supervisor = makeSupervisor();
    bootParkWithoutRuntime(supervisor, 'absent', () => {});
    await bootStartSidecarAfterCoquiExtras(supervisor, async () => {});
    expect(supervisor.parked()).toBeNull();
    expect(supervisor.recycling()).toBe(false);
    await supervisor.stop();
  });

  it('auto-start off: a Python that needs a rebuild does not park either', () => {
    vi.stubEnv('DISABLE_AUTOSTART_SIDECAR', '1');
    const park = vi.fn();
    bootParkForPythonRebuild({ park }, 'python', () => {});
    expect(park).not.toHaveBeenCalled();
  });

  it('parks for a Python rebuild, with one log line', () => {
    vi.stubEnv('DISABLE_AUTOSTART_SIDECAR', undefined);
    const park = vi.fn();
    const log = vi.fn();
    bootParkForPythonRebuild({ park }, 'python', log);
    expect(park).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it.each(['card', 'torch', null] as const)('does not park for needsRebuild %s', (needs) => {
    vi.stubEnv('DISABLE_AUTOSTART_SIDECAR', undefined);
    const park = vi.fn();
    bootParkForPythonRebuild({ park }, needs, () => {});
    expect(park).not.toHaveBeenCalled();
  });

  it('a runtime whose python is gone is parked at boot', () => {
    vi.stubEnv('DISABLE_AUTOSTART_SIDECAR', undefined);
    vi.stubEnv('SIDECAR_VENV_DIR', undefined);
    const root = mkdtempSync(join(tmpdir(), 'gone-python-'));
    const venv = join(root, 'server', 'tts-sidecar', '.venv');
    mkdirSync(venv, { recursive: true });
    writeFileSync(join(venv, '.venv-stamp.json'), '{"profile":"cpu"}');
    const park = vi.fn();
    try {
      bootParkForPythonRebuild({ park }, needsPythonRebuild(root) ? 'python' : null, () => {});
      expect(park).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('main() parks for a Python rebuild before the first start', () => {
    const source = readFileSync(fileURLToPath(new URL('./index.ts', import.meta.url)), 'utf8');
    const park = source.indexOf('bootParkForPythonRebuild(');
    const call = source.lastIndexOf('bootParkForPythonRebuild(');
    expect(park).toBeGreaterThan(-1);
    expect(source.slice(call, call + 200)).toContain('needsPythonRebuild(bootRepoRoot)');
    expect(call).toBeLessThan(
      source.indexOf('void bootStartSidecarAfterCoquiExtras(sidecarSupervisor'),
    );
  });
});

/* Plan 307 task 6 (#433) — a container whose image has other requirements
   updates the runtime at boot, with the engine parked. Real runtime folder,
   real supervisor and VenvBootstrap, fake spawns. */
describe('boot updates the runtime after an image update (#433)', () => {
  const UPDATING = 'The voice engine runtime is being updated.';
  const roots: string[] = [];
  let vendorSpy: { mockRestore(): void };

  beforeEach(() => {
    /* A container is Linux without a card here; a Mac host would answer 'apple'. */
    vendorSpy = vi.spyOn(accelerator, 'detectVendor').mockReturnValue('cpu');
    vi.stubEnv('SIDECAR_VENV_DIR', undefined);
    vi.stubEnv('PIP_CONSTRAINT', undefined);
    vi.stubEnv('ACCELERATOR', undefined);
    vi.stubEnv('DISABLE_AUTOSTART_SIDECAR', undefined);
    vi.stubEnv('CASTWRIGHT_CONTAINER', '1');
    _resetDetectedVendorForTests();
  });
  afterEach(() => {
    vendorSpy.mockRestore();
    _resetDetectedVendorForTests();
    vi.unstubAllEnvs();
    registerVenvBootstrap(new VenvBootstrap({ repoRoot: '/r' }));
    for (const d of roots.splice(0))
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  /** A repo root with requirements files and a runtime stamped as matching them. */
  function makeRoot() {
    const root = mkdtempSync(join(tmpdir(), 'update-boot-'));
    roots.push(root);
    const sidecar = join(root, 'server', 'tts-sidecar');
    mkdirSync(join(sidecar, 'requirements'), { recursive: true });
    writeFileSync(join(sidecar, 'python-tag.txt'), 'cp312\n');
    for (const f of ['cpu', 'nvidia-cuda', 'amd-rocm', 'base', 'speaker-qa']) {
      writeFileSync(join(sidecar, 'requirements', `${f}.txt`), `${f}==1\n`);
    }
    const constraints = join(root, 'constraints.txt');
    writeFileSync(constraints, 'numpy==1\n');
    vi.stubEnv('PIP_CONSTRAINT', constraints);
    const dir = join(sidecar, '.venv');
    mkdirSync(join(dir, 'bin'), { recursive: true });
    mkdirSync(join(dir, 'Scripts'), { recursive: true });
    writeFileSync(join(dir, 'bin', 'python'), '');
    writeFileSync(join(dir, 'Scripts', 'python.exe'), '');
    mkdirSync(join(dir, 'Lib', 'site-packages', 'fastapi'), { recursive: true });
    writeFileSync(join(dir, '.venv-stamp.json'), JSON.stringify(resolveRequired(sidecar, 'cpu')));
    const changeRequirements = () =>
      writeFileSync(join(sidecar, 'requirements', 'base.txt'), 'base==2\n');
    const changeList = () => writeFileSync(constraints, 'numpy==2\n');
    return { root, dir, changeRequirements, changeList };
  }

  function makeBoot(
    root: string,
    opts: {
      exitCode?: number;
      onBootstrap?: () => void;
      isShuttingDown?: () => boolean;
      noPython?: boolean;
      log?: (message: string) => void;
    } = {},
  ) {
    const order: string[] = [];
    const sup = createSidecarSupervisor({
      buildOpts: async () => ({ autoStart: true, modelKey: 'kokoro-v1' as never, repoRoot: root }),
      spawnFn: async () => {
        order.push('start');
        return { pid: 1, child: {}, kill: async () => {} } as never;
      },
      log: () => {},
      warn: () => {},
    });
    const bootstrap = new VenvBootstrap({
      repoRoot: root,
      findPythonFn: () => (opts.noPython ? null : { cmd: 'python3.12', args: [] }),
      spawnFn: (_cmd, args) => {
        /* The driver check (#6319) passes and is not a bootstrap. */
        const check = args.includes('--check');
        if (!check) {
          order.push(sup.parked() === UPDATING ? 'update (parked)' : 'update');
          opts.onBootstrap?.();
        }
        const child = Object.assign(new EventEmitter(), {
          stdout: new EventEmitter(),
          stderr: new EventEmitter(),
        });
        queueMicrotask(() => child.emit('close', check ? 0 : (opts.exitCode ?? 0)));
        return child as never;
      },
      getSupervisorFn: () => sup,
    });
    /* As the routes do, so boot can see a job that one of them started. */
    registerVenvBootstrap(bootstrap);
    const run = () =>
      bootStartSidecarAfterCoquiExtras(
        sup,
        afterRuntimeUpdate(
          () => bootUpdateRuntime(sup, bootstrap, root, opts.log ?? (() => {})),
          async () => void order.push('coqui'),
        ),
        opts.isShuttingDown,
      );
    return { sup, bootstrap, order, run };
  }

  async function quietly(fn: () => Promise<void>): Promise<void> {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await fn();
    } finally {
      warn.mockRestore();
    }
  }

  it.each(['changeRequirements', 'changeList'] as const)(
    '%s: parks, updates, runs the Coqui extras, then starts the engine',
    async (change) => {
      const made = makeRoot();
      made[change]();
      const { sup, order, run } = makeBoot(made.root);
      const done = run();
      /* Parked before anything is awaited, so no request meets an unparked engine. */
      expect(sup.parked()).toBe(UPDATING);
      await done;
      expect(order).toEqual(['update (parked)', 'coqui', 'start']);
      expect(sup.parked()).toBeNull();
      expect(sup.current()).not.toBeNull();
      await sup.stop();
    },
  );

  it('a card that does not match the runtime releases the park and starts the engine as it is', async () => {
    const made = makeRoot();
    writeFileSync(
      join(made.dir, '.venv-stamp.json'),
      JSON.stringify(resolveRequired(join(made.root, 'server', 'tts-sidecar'), 'nvidia')),
    );
    made.changeRequirements();
    const { sup, order, run, bootstrap } = makeBoot(made.root);
    const done = run();
    /* The card is not known yet, so the park is already in place. */
    expect(sup.parked()).toBe(UPDATING);
    await done;
    expect(order).toEqual(['coqui', 'start']);
    expect(sup.parked()).toBeNull();
    expect(sup.current()).not.toBeNull();
    expect(bootstrap.getActiveJob()).toBeNull();
    await sup.stop();
  });

  /** Both Qwen package records in the fake runtime, the files being the new package's. */
  function addBothQwenRecords(dir: string) {
    const sp = join(dir, 'Lib', 'site-packages');
    const models = join(sp, 'qwen_tts', 'core', 'models');
    mkdirSync(models, { recursive: true });
    writeFileSync(join(models, 'modeling_qwen3_tts.py'), 'hello\n');
    const record = (name: string, hash: string) => {
      mkdirSync(join(sp, name));
      writeFileSync(
        join(sp, name, 'RECORD'),
        `qwen_tts/core/models/modeling_qwen3_tts.py,sha256=${hash},6\n`,
      );
    };
    const old = 'qwen_tts-0.1.1.dist-info';
    record(old, 'AAAA');
    record('qwen_tts_hf-0.1.1.post1.dist-info', 'WJG1tSLV3whtD_CxEPvZ0hu0_HFjrzTQgoai6Eb2vgM');
    return join(sp, old);
  }

  it('an update removes the leftover Qwen package record (#1228)', async () => {
    const made = makeRoot();
    made.changeRequirements();
    const oldRecord = addBothQwenRecords(made.dir);
    const { sup, order, run } = makeBoot(made.root);
    await run();
    expect(order).toEqual(['update (parked)', 'coqui', 'start']);
    expect(existsSync(oldRecord)).toBe(false);
    await sup.stop();
  });

  it.each([
    ['a failed update', true, 1],
    ['no update', false, 0],
  ])('%s leaves the Qwen package records alone (#1228)', async (_name, change, exitCode) => {
    const made = makeRoot();
    if (change) made.changeRequirements();
    const oldRecord = addBothQwenRecords(made.dir);
    const { sup, run } = makeBoot(made.root, { exitCode });
    await quietly(run);
    expect(existsSync(oldRecord)).toBe(true);
    await sup.stop();
  });

  it('unchanged requirements start no update', async () => {
    const { root } = makeRoot();
    const { sup, order, run, bootstrap } = makeBoot(root);
    await run();
    expect(order).toEqual(['coqui', 'start']);
    expect(bootstrap.getActiveJob()).toBeNull();
    await sup.stop();
  });

  it('never outside a container', async () => {
    const made = makeRoot();
    made.changeRequirements();
    vi.stubEnv('CASTWRIGHT_CONTAINER', undefined);
    const { sup, order, run } = makeBoot(made.root);
    await run();
    expect(order).toEqual(['coqui', 'start']);
    await sup.stop();
  });

  it('a changed card setting starts no update', async () => {
    const made = makeRoot();
    made.changeRequirements();
    vi.stubEnv('ACCELERATOR', 'nvidia');
    const { sup, order, run } = makeBoot(made.root);
    await run();
    expect(order).toEqual(['coqui', 'start']);
    await sup.stop();
  });

  const fellBackFromAmd = (dir: string) => {
    vi.stubEnv('ACCELERATOR', 'amd');
    writeFileSync(
      join(dir, '.accelerator-fallback.json'),
      '{"requested":"amd","effective":"cpu","reason":"rocm-install-failed"}',
    );
  };

  it('a card setting that already fell back to CPU still updates changed requirements', async () => {
    const made = makeRoot();
    made.changeRequirements();
    fellBackFromAmd(made.dir);
    const { sup, order, run } = makeBoot(made.root);
    await run();
    expect(order).toEqual(['update (parked)', 'coqui', 'start']);
    await sup.stop();
  });

  it('a card setting that already fell back to CPU starts no update when nothing changed', async () => {
    const made = makeRoot();
    fellBackFromAmd(made.dir);
    const { sup, order, run } = makeBoot(made.root);
    await run();
    expect(order).toEqual(['coqui', 'start']);
    await sup.stop();
  });

  it('failed, core package still there: starts the engine on the old runtime', async () => {
    const made = makeRoot();
    made.changeRequirements();
    const { sup, order, run, bootstrap } = makeBoot(made.root, { exitCode: 1 });
    await quietly(run);
    expect(order).toEqual(['update (parked)', 'coqui', 'start']);
    expect(sup.parked()).toBeNull();
    expect(bootstrap.runtimeUpdate()).toEqual({ state: 'failed' });
    await sup.stop();
  });

  it('failed, core package gone: parks as missing and starts nothing', async () => {
    const made = makeRoot();
    made.changeRequirements();
    const { sup, order, run, bootstrap } = makeBoot(made.root, {
      exitCode: 1,
      onBootstrap: () => rmSync(join(made.dir, 'Lib'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
    });
    await quietly(run);
    expect(order).toEqual(['update (parked)']);
    /* Not "being updated": nothing is running, and a restart must say why. */
    expect(sup.parked()).toBe(PARKED_RUNTIME_MISSING);
    expect(bootstrap.runtimeUpdate()).toEqual({ state: 'failed' });
    await sup.stop();
  });

  it('failed, core package gone, auto-start off: parks nothing', async () => {
    const made = makeRoot();
    made.changeRequirements();
    vi.stubEnv('DISABLE_AUTOSTART_SIDECAR', '1');
    const { sup, run } = makeBoot(made.root, {
      exitCode: 1,
      onBootstrap: () =>
        rmSync(join(made.dir, 'Lib'), {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        }),
    });
    await quietly(run);
    expect(sup.parked()).toBeNull();
    await sup.stop();
  });

  it.each([
    ['core package still there', false],
    ['core package gone', true],
  ])('failed, %s, auto-start turned off during the update: not parked', async (_n, lost) => {
    const made = makeRoot();
    made.changeRequirements();
    const { sup, order, run } = makeBoot(made.root, {
      exitCode: 1,
      onBootstrap: () => {
        vi.stubEnv('DISABLE_AUTOSTART_SIDECAR', '1');
        if (lost)
          rmSync(join(made.dir, 'Lib'), {
            recursive: true,
            force: true,
            maxRetries: 5,
            retryDelay: 100,
          });
      },
    });
    await quietly(run);
    expect(order[0]).toBe('update (parked)');
    expect(sup.parked()).toBeNull();
    await sup.stop();
  });

  it('auto-start off: updates without parking', async () => {
    const made = makeRoot();
    made.changeRequirements();
    vi.stubEnv('DISABLE_AUTOSTART_SIDECAR', '1');
    const { sup, order, run } = makeBoot(made.root);
    await run();
    expect(order[0]).toBe('update');
    expect(sup.parked()).toBeNull();
    await sup.stop();
  });

  it('shutdown during the update: the engine is not started', async () => {
    const made = makeRoot();
    made.changeRequirements();
    let down = false;
    const { order, run } = makeBoot(made.root, {
      isShuttingDown: () => down,
      onBootstrap: () => (down = true),
    });
    await run();
    expect(order).toEqual(['update (parked)']);
  });

  /* #6264 — the card probe takes a while, and a runtime job asked for in that
     time takes the engine over. */
  describe('a runtime job asked for during the card check', () => {
    function rebuildSpawn(dir: string, { core = true } = {}) {
      return () => {
        mkdirSync(join(dir, 'bin'), { recursive: true });
        mkdirSync(join(dir, 'Scripts'), { recursive: true });
        writeFileSync(join(dir, 'bin', 'python'), '');
        writeFileSync(join(dir, 'Scripts', 'python.exe'), '');
        if (core) mkdirSync(join(dir, 'Lib', 'site-packages', 'fastapi'), { recursive: true });
        writeFileSync(join(dir, '.venv-stamp.json'), '{"profile":"cpu"}');
      };
    }

    it('a rebuild still running: boot updates and starts nothing, the rebuild starts the engine', async () => {
      const made = makeRoot();
      made.changeRequirements();
      const { sup, order, run, bootstrap } = makeBoot(made.root, {
        onBootstrap: rebuildSpawn(made.dir),
      });
      const done = run();
      const job = bootstrap.start({ mode: 'rebuild' });
      await done;
      expect(order).not.toContain('start');
      expect(order).not.toContain('coqui');
      expect(sup.parked()).toBe(UPDATING);
      await bootstrap.waitFor(job.id);
      /* One bootstrap run (the rebuild's) and one start. */
      expect(order).toEqual(['update (parked)', 'start']);
      expect(sup.parked()).toBeNull();
      await sup.stop();
    });

    it('a job that already started the engine: boot does not update or start it again', async () => {
      const made = makeRoot();
      made.changeRequirements();
      const { sup, order, run, bootstrap } = makeBoot(made.root);
      const done = run();
      const job = bootstrap.start();
      await done;
      await bootstrap.waitFor(job.id);
      expect(order).toEqual(['start']);
      expect(sup.parked()).toBeNull();
      await sup.stop();
    });

    it('a rebuild that fails and keeps a runtime that can run releases the engine', async () => {
      const made = makeRoot();
      made.changeRequirements();
      const { sup, order, run, bootstrap } = makeBoot(made.root, {
        exitCode: 1,
        onBootstrap: rebuildSpawn(made.dir),
      });
      await quietly(async () => {
        const done = run();
        const job = bootstrap.start({ mode: 'rebuild' });
        await done;
        await bootstrap.waitFor(job.id);
      });
      expect(order).toEqual(['update (parked)', 'start']);
      expect(sup.parked()).toBeNull();
      await sup.stop();
    });

    it('a rebuild that fails and leaves no core package parks as missing', async () => {
      const made = makeRoot();
      made.changeRequirements();
      const { sup, order, run, bootstrap } = makeBoot(made.root, {
        exitCode: 1,
        onBootstrap: rebuildSpawn(made.dir, { core: false }),
      });
      await quietly(async () => {
        const done = run();
        const job = bootstrap.start({ mode: 'rebuild' });
        await done;
        await bootstrap.waitFor(job.id);
      });
      expect(order).toEqual(['update (parked)']);
      expect(sup.parked()).toBe(PARKED_RUNTIME_MISSING);
      await sup.stop();
    });

    it('a rebuild that fails before the check answers releases the engine once', async () => {
      const made = makeRoot();
      made.changeRequirements();
      const { sup, order, run, bootstrap } = makeBoot(made.root, { noPython: true });
      await quietly(async () => {
        const done = run();
        const job = bootstrap.start({ mode: 'rebuild' });
        await done;
        await bootstrap.waitFor(job.id);
      });
      expect(order).toEqual(['start']);
      expect(sup.parked()).toBeNull();
      await sup.stop();
    });

    it('stepping aside is logged: the update waits for the next start', async () => {
      const made = makeRoot();
      made.changeRequirements();
      const lines: string[] = [];
      const { sup, run, bootstrap } = makeBoot(made.root, { log: (m) => lines.push(m) });
      const done = run();
      const job = bootstrap.start();
      await done;
      await bootstrap.waitFor(job.id);
      expect(lines).toEqual([
        '[sidecar] another job has the voice engine; a pending runtime update waits for the next start.',
      ]);
      await sup.stop();
    });

    /* With no profile in the stamp the park comes before the requirement files
       are read, so a file that is gone fails the check itself. */
    it('a check that fails after a job took over still steps aside', async () => {
      const made = makeRoot();
      writeFileSync(join(made.dir, '.venv-stamp.json'), '{}');
      const { sup, order, run, bootstrap } = makeBoot(made.root);
      await quietly(async () => {
        const done = run();
        rmSync(join(made.root, 'server', 'tts-sidecar', 'requirements', 'base.txt'));
        const job = bootstrap.start();
        await done;
        await bootstrap.waitFor(job.id);
      });
      expect(order).toEqual(['start']);
      await sup.stop();
    });

    it('auto-start turned off during the check: boot still updates and releases the park', async () => {
      const made = makeRoot();
      made.changeRequirements();
      const { sup, order, run } = makeBoot(made.root);
      const done = run();
      vi.stubEnv('DISABLE_AUTOSTART_SIDECAR', '1');
      await done;
      expect(order.slice(0, 2)).toEqual(['update (parked)', 'coqui']);
      expect(sup.parked()).toBeNull();
      await sup.stop();
    });
  });

  it('main() runs the update through bootStartSidecarAfterCoquiExtras', () => {
    const source = readFileSync(fileURLToPath(new URL('./index.ts', import.meta.url)), 'utf8');
    const wired = source.indexOf('void bootStartSidecarAfterCoquiExtras(sidecarSupervisor');
    const block = source.slice(wired, source.indexOf('registerActiveSupervisor(sidecarSupervisor)'));
    expect(block).toContain(
      'bootUpdateRuntime(sidecarSupervisor!, getVenvBootstrap(), bootRepoRoot)',
    );
  });
});

/* #6264 — a Rebuild or install must not remove the runtime under boot's pip run;
   the route refuses on this flag (routes/venv-bootstrap.route.test.ts). */
describe('boot marks the runtime as in use while the extras run (#6264)', () => {
  const supervisor = () => ({ start: vi.fn(async () => {}), parked: () => null });

  it.each(['succeed', 'throw'])('set during the extras, clear after they %s', async (outcome) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const seen: boolean[] = [isBootInRuntime()];
    try {
      await bootStartSidecarAfterCoquiExtras(supervisor(), async () => {
        seen.push(isBootInRuntime());
        if (outcome === 'throw') throw new Error('pip exploded');
      });
    } finally {
      warn.mockRestore();
    }
    seen.push(isBootInRuntime());
    expect(seen).toEqual([false, true, false]);
  });
});

/* #6319 — the real server start reaches the Whisper library step. */
describe('bootStartSidecarAfterCoquiExtras and the Whisper graphics card library (#6319)', () => {
  afterEach(() => {
    setAfterRuntimeInstalled(null);
    vi.unstubAllEnvs();
  });

  it.each([
    ['a start that ran', 'none'],
    ['a start left to a runtime job', 'left-to-job'],
  ] as const)('looks for it after %s', async (_name, outcome) => {
    vi.stubEnv('ASR_DEVICE', 'cuda');
    const install = new WhisperInstallBootstrap({
      repoRoot: '/repo',
      detectFn: () => 'ready',
      gpuLibraryFn: () => 'missing',
    });
    const startLibrary = vi.spyOn(install, 'startGpuLibrary').mockReturnValue({} as never);
    registerWhisperInstall(install);

    await bootStartSidecarAfterCoquiExtras(
      { start: vi.fn(async () => {}) },
      Object.assign(async () => {}, { runtimeUpdate: async () => outcome }),
    );
    await vi.waitFor(() => expect(startLibrary).toHaveBeenCalledTimes(1));
  });
});

describe('main() picks up the analysis cache first (#6599)', () => {
  /* main() cannot run here (it binds a port), so pin the order in its source. */
  const source = readFileSync(fileURLToPath(new URL('./index.ts', import.meta.url)), 'utf8');

  it.each([
    'runUpgradeCoordinator({',
    'bootRepairDuplicateBookIds();',
    'fsckAllBooks()',
    'replayAllRestructureEditsJournals()',
    'listenWithAutoRebind(server',
  ])('awaits the pick-up before %s', (later) => {
    const main = source.slice(source.indexOf('async function main()'));
    const pickup = main.indexOf('await pickUpAnalysisCache(repoRoot,');
    expect(pickup, 'main() must await pickUpAnalysisCache(repoRoot)').toBeGreaterThan(-1);
    expect(main.indexOf(later)).toBeGreaterThan(pickup);
  });

  /* Without it the pick-up falls back to the highest release below this one,
     which is the wrong folder after a held-back update. */
  it('tells the pick-up which version ran last', () => {
    expect(source).toMatch(
      /await pickUpAnalysisCache\(repoRoot, \{\s*readLastRunVersion: async \(\) => \(await readUserSettings\(\)\)\.lastSeenAppVersion,\s*\}\);/,
    );
  });
});

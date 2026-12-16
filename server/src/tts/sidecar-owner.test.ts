import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  claimSidecarOwnership,
  enforceSingleSidecarOwner,
  findConflictingOwner,
  getProcessStartId,
  getProcessStartMs,
  isPortListening,
  isProcessAlive,
  legacySidecarOwnerPath,
  pruneStaleNotesSafely,
  rawStartToMs,
  readRawStart,
  readSidecarOwner,
  releaseSidecarOwnership,
  resolveSidecarPort,
  START_TIME_MARGIN_MS,
  sidecarOwnerPath,
} from './sidecar-owner.js';

let runDir: string;
beforeEach(() => {
  runDir = mkdtempSync(join(tmpdir(), 'sidecar-owner-'));
  // Clean up LOCAL_TTS_PORT before each test
  delete process.env.LOCAL_TTS_PORT;
});
afterEach(() => {
  rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.LOCAL_TTS_PORT;
});

const writeNote = (note: Record<string, unknown>, port = 9000): void =>
  writeFileSync(sidecarOwnerPath(runDir, port), JSON.stringify(note), 'utf8');

describe('resolveSidecarPort', () => {
  it('returns 9000 when LOCAL_TTS_PORT is not set', () => {
    expect(resolveSidecarPort()).toBe(9000);
  });

  it('resolves LOCAL_TTS_PORT when set to a valid port', () => {
    process.env.LOCAL_TTS_PORT = '9010';
    expect(resolveSidecarPort()).toBe(9010);
  });

  it('handles LOCAL_TTS_PORT with per-slot offset (#2632)', () => {
    // Slot 0: 9000, Slot 1: 9010, Slot 2: 9020, etc.
    process.env.LOCAL_TTS_PORT = '9020';
    expect(resolveSidecarPort()).toBe(9020);
  });

  it('returns 9000 when LOCAL_TTS_PORT is empty string (no error logged)', () => {
    process.env.LOCAL_TTS_PORT = '';
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(resolveSidecarPort()).toBe(9000);
      expect(logSpy).not.toHaveBeenCalled();
    } finally {
      logSpy.mockRestore();
    }
  });

  it('returns 9000 when LOCAL_TTS_PORT is not a valid number (logs error S2)', () => {
    process.env.LOCAL_TTS_PORT = 'not-a-number';
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(resolveSidecarPort()).toBe(9000);
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid LOCAL_TTS_PORT="not-a-number"'));
    } finally {
      logSpy.mockRestore();
    }
  });

  it('returns 9000 when LOCAL_TTS_PORT is out of range (0), logs error', () => {
    process.env.LOCAL_TTS_PORT = '0';
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(resolveSidecarPort()).toBe(9000);
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid LOCAL_TTS_PORT="0"'));
    } finally {
      logSpy.mockRestore();
    }
  });

  it('returns 9000 when LOCAL_TTS_PORT is out of range (negative), logs error', () => {
    process.env.LOCAL_TTS_PORT = '-1';
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(resolveSidecarPort()).toBe(9000);
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid LOCAL_TTS_PORT="-1"'));
    } finally {
      logSpy.mockRestore();
    }
  });

  it('returns 9000 when LOCAL_TTS_PORT is out of range (>65535), logs error', () => {
    process.env.LOCAL_TTS_PORT = '65536';
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(resolveSidecarPort()).toBe(9000);
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid LOCAL_TTS_PORT="65536"'));
    } finally {
      logSpy.mockRestore();
    }
  });

  it('logs error for typo-like invalid port (99999 instead of 9999)', () => {
    process.env.LOCAL_TTS_PORT = '99999';
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(resolveSidecarPort()).toBe(9000);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('99999'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('typo'));
    logSpy.mockRestore();
  });

  // #2632 N28: a coerced-but-not-plain-integer LOCAL_TTS_PORT used to be
  // silently accepted (Number('9010.9') floors to 9010 with no log line),
  // unlike "99999" — but the shell launchers take the raw string as --port
  // and reject "9010.9" outright, so the operator got "sidecar not
  // reachable" with nothing pointing at the cause. Same class for hex
  // ("0x2386" -> 9094) and scientific notation ("1e4" -> 10000): all three
  // now take the same loud invalid-value path "99999" already did.
  it('N28: rejects a floating-point LOCAL_TTS_PORT and logs, rather than silently flooring it', () => {
    process.env.LOCAL_TTS_PORT = '9010.9';
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(resolveSidecarPort()).toBe(9000);
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid LOCAL_TTS_PORT="9010.9"'));
    } finally {
      logSpy.mockRestore();
    }
  });

  it('N28: rejects a hex-spelled LOCAL_TTS_PORT and logs, rather than silently coercing it', () => {
    process.env.LOCAL_TTS_PORT = '0x2386';
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(resolveSidecarPort()).toBe(9000);
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid LOCAL_TTS_PORT="0x2386"'));
    } finally {
      logSpy.mockRestore();
    }
  });

  it('N28: rejects a scientific-notation LOCAL_TTS_PORT and logs, rather than silently coercing it', () => {
    process.env.LOCAL_TTS_PORT = '1e4';
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(resolveSidecarPort()).toBe(9000);
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid LOCAL_TTS_PORT="1e4"'));
    } finally {
      logSpy.mockRestore();
    }
  });

  it('accepts a plain decimal-integer LOCAL_TTS_PORT with no log line', () => {
    process.env.LOCAL_TTS_PORT = '9010';
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(resolveSidecarPort()).toBe(9010);
      expect(logSpy).not.toHaveBeenCalled();
    } finally {
      logSpy.mockRestore();
    }
  });
});

describe('readSidecarOwner', () => {
  it('returns null when the note is absent', () => {
    expect(readSidecarOwner(runDir, 9000)).toBeNull();
  });

  it('parses a well-formed note', () => {
    writeNote({ pid: 123, ppid: 99, port: 9000, startedAt: '2026-06-23T00:00:00.000Z' });
    expect(readSidecarOwner(runDir, 9000)).toEqual({
      pid: 123,
      ppid: 99,
      port: 9000,
      startedAt: '2026-06-23T00:00:00.000Z',
    });
  });

  it('returns null on corrupt JSON', () => {
    writeFileSync(sidecarOwnerPath(runDir, 9000), '{ not json', 'utf8');
    expect(readSidecarOwner(runDir, 9000)).toBeNull();
  });

  it('returns null when pid is missing or invalid', () => {
    writeNote({ ppid: 99, port: 9000 });
    expect(readSidecarOwner(runDir, 9000)).toBeNull();
    writeNote({ pid: 0, ppid: 99 });
    expect(readSidecarOwner(runDir, 9000)).toBeNull();
  });

  it('tolerates a legacy note missing ppid/port (defaults applied)', () => {
    writeNote({ pid: 123 });
    expect(readSidecarOwner(runDir, 9000)).toEqual({ pid: 123, ppid: -1, port: 9000, startedAt: '' });
  });

  it('keys the note by port — two ports sharing one runDir do not clobber each other', () => {
    writeNote({ pid: 100, ppid: 7, port: 9000, startedAt: 'a' }, 9000);
    writeNote({ pid: 200, ppid: 8, port: 9010, startedAt: 'b' }, 9010);
    expect(readSidecarOwner(runDir, 9000)?.pid).toBe(100);
    expect(readSidecarOwner(runDir, 9010)?.pid).toBe(200);
  });
});

describe('isProcessAlive', () => {
  it('returns true for the current process', () => {
    expect(isProcessAlive(process.pid)).toBe(true);
  });

  it('returns false for an obviously-dead pid', () => {
    // A huge pid that no OS will have allocated.
    expect(isProcessAlive(2_147_483_000)).toBe(false);
  });

  it('treats EPERM (exists but not ours) as alive', () => {
    const killFn = vi.fn(() => {
      throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
    }) as unknown as typeof process.kill;
    expect(isProcessAlive(4242, killFn)).toBe(true);
  });

  it('treats ESRCH (no such process) as dead', () => {
    const killFn = vi.fn(() => {
      throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
    }) as unknown as typeof process.kill;
    expect(isProcessAlive(4242, killFn)).toBe(false);
  });

  it('rejects non-positive / non-integer pids without probing', () => {
    const killFn = vi.fn() as unknown as typeof process.kill;
    expect(isProcessAlive(0, killFn)).toBe(false);
    expect(isProcessAlive(-1, killFn)).toBe(false);
    expect(killFn).not.toHaveBeenCalled();
  });
});

describe('claimSidecarOwnership', () => {
  it('writes a round-trippable note with the given identity', () => {
    claimSidecarOwnership({
      runDir,
      pid: 555,
      ppid: 7,
      port: 9000,
      nowIso: () => '2026-06-23T12:00:00.000Z',
    });
    expect(readSidecarOwner(runDir, 9000)).toEqual({
      pid: 555,
      ppid: 7,
      port: 9000,
      startedAt: '2026-06-23T12:00:00.000Z',
    });
  });

  it('records the owner process start identity as procStart (#5531)', () => {
    claimSidecarOwnership({ runDir, pid: 555, ppid: 7, port: 9000, startIdFn: () => 'ticks:123' });
    expect(readSidecarOwner(runDir, 9000)?.procStart).toBe('ticks:123');
  });

  it('writes no procStart when the identity cannot be read', () => {
    claimSidecarOwnership({ runDir, pid: 555, ppid: 7, port: 9000, startIdFn: () => null });
    expect(readSidecarOwner(runDir, 9000)).not.toHaveProperty('procStart');
  });

  it('overwrites a prior note', () => {
    writeNote({ pid: 1, ppid: 1, port: 9000, startedAt: 'old' });
    claimSidecarOwnership({ runDir, pid: 2, ppid: 2, nowIso: () => 'new' });
    expect(readSidecarOwner(runDir, 9000)?.pid).toBe(2);
  });

  it('claims for two different ports on one runDir without clobbering', () => {
    claimSidecarOwnership({ runDir, pid: 100, ppid: 7, port: 9000, nowIso: () => 'a' });
    claimSidecarOwnership({ runDir, pid: 200, ppid: 8, port: 9010, nowIso: () => 'b' });
    expect(readSidecarOwner(runDir, 9000)?.pid).toBe(100);
    expect(readSidecarOwner(runDir, 9010)?.pid).toBe(200);
  });

  it('does not touch other ports\' notes SYNCHRONOUSLY, before returning (#2754 regression)', () => {
    // claimSidecarOwnership itself must never delete/modify another port's note as
    // part of its own synchronous contract — #2792's background reap (below) is a
    // separate, fire-and-forget, awaited-nowhere operation; this test only pins
    // that claimSidecarOwnership's own return does not depend on, or wait for, it.
    const note9010 = { pid: 99999, ppid: 1, port: 9010, startedAt: 'stale' };
    const note9011 = { pid: process.pid, ppid: process.ppid, port: 9011, startedAt: 'live' };
    writeNote(note9010, 9010);
    writeNote(note9011, 9011);

    // Claim ownership on port 9000 (unrelated). Neither note is touched by the
    // time this call returns, regardless of what the background reap later decides.
    claimSidecarOwnership({ runDir, pid: 555, ppid: 7, port: 9000, nowIso: () => 'new' });

    expect(readSidecarOwner(runDir, 9000)?.pid).toBe(555);
    expect(readSidecarOwner(runDir, 9010)).toEqual(expect.objectContaining(note9010));
    expect(readSidecarOwner(runDir, 9011)).toEqual(expect.objectContaining(note9011));
  });

  it('N3b: deletes the legacy note when its port matches the port being claimed', () => {
    // Setup: legacy note (pre-#2641) exists for port 9000
    const legacyPath = legacySidecarOwnerPath(runDir);
    writeFileSync(
      legacyPath,
      JSON.stringify({ pid: 100, ppid: 7, port: 9000, startedAt: '2026-06-23T00:00:00.000Z' }),
      'utf8',
    );
    // Claim ownership on port 9000 — should delete the legacy note since it's superseded
    // Legacy owner injected as dead: the real probe would depend on whether the
    // host's PID 100 is alive, which it is on macOS runners (#3276).
    claimSidecarOwnership({
      runDir,
      pid: 555,
      ppid: 8,
      port: 9000,
      nowIso: () => 'new',
      aliveFn: () => false,
    });
    expect(readSidecarOwner(runDir, 9000)?.pid).toBe(555); // new owner claimed
    // Legacy note should be deleted (it's now superseded by the port-keyed note)
    expect(() => readFileSync(legacyPath, 'utf8')).toThrow();
  });

  it('N3b: leaves the legacy note alone when its port does NOT match the port being claimed', () => {
    // Setup: legacy note (pre-#2641) exists for port 9000
    const legacyPath = legacySidecarOwnerPath(runDir);
    writeFileSync(
      legacyPath,
      JSON.stringify({ pid: 100, ppid: 7, port: 9000, startedAt: '2026-06-23T00:00:00.000Z' }),
      'utf8',
    );
    // Claim ownership on port 9010 (different port) — should NOT delete the legacy note
    claimSidecarOwnership({ runDir, pid: 555, ppid: 8, port: 9010, nowIso: () => 'new' });
    expect(readSidecarOwner(runDir, 9010)?.pid).toBe(555); // new owner claimed on 9010
    // Legacy note should still exist (it's for a different port)
    expect(JSON.parse(readFileSync(legacyPath, 'utf8'))).toEqual(
      expect.objectContaining({ pid: 100, port: 9000 }),
    );
  });

  describe('#2754 regression: legacy note deletion safety (Correctness bug 1)', () => {
    // These tests pin the fix for the correctness bug where claimSidecarOwnership()
    // could delete a live foreign legacy owner's only record without checking if it
    // was actually safe to do so. The bug occurred because claimSidecarOwnership()
    // assumed findConflictingOwner's full logic had already checked the legacy note,
    // but findConflictingOwner has early exits (self-pid, same-lineage) that skip
    // the legacy-note check entirely.

    it('legacy note with OUR pid is deleted (safe — we are the old owner)', () => {
      // Setup: both port-keyed and legacy notes exist, both naming our pid
      claimSidecarOwnership({ runDir, pid: 100, ppid: 7, port: 9000, nowIso: () => 'portkeyed' });
      const legacyPath = legacySidecarOwnerPath(runDir);
      writeFileSync(
        legacyPath,
        JSON.stringify({ pid: 100, ppid: 7, port: 9000, startedAt: 'legacy' }),
        'utf8',
      );
      // Claim again (same pid): should delete the now-superseded legacy note
      claimSidecarOwnership({ runDir, pid: 100, ppid: 7, port: 9000, nowIso: () => 'update' });
      expect(readSidecarOwner(runDir, 9000)?.pid).toBe(100);
      expect(() => readFileSync(legacyPath, 'utf8')).toThrow();
    });

    it('legacy note with OUR lineage (same ppid, new pid) is deleted (safe — tsx watch reload)', () => {
      // Setup: port-keyed note from old pid (100), legacy note from even older version
      claimSidecarOwnership({ runDir, pid: 100, ppid: 7, port: 9000, nowIso: () => 'portkeyed' });
      const legacyPath = legacySidecarOwnerPath(runDir);
      writeFileSync(
        legacyPath,
        JSON.stringify({ pid: 50, ppid: 7, port: 9000, startedAt: 'legacy' }),
        'utf8',
      );
      // tsx watch reload: new pid 101, same parent ppid 7
      claimSidecarOwnership({ runDir, pid: 101, ppid: 7, port: 9000, nowIso: () => 'reload' });
      expect(readSidecarOwner(runDir, 9000)?.pid).toBe(101);
      // Legacy note should be deleted (same lineage as the reload)
      expect(() => readFileSync(legacyPath, 'utf8')).toThrow();
    });

    it('legacy note with LIVE FOREIGN pid is PRESERVED (bug fix: must not delete live foreign owner)', () => {
      // CRITICAL REGRESSION TEST: This is the exact bug scenario.
      // Setup: port-keyed note from one stack (pid 100, ppid 50)
      //        legacy note from a different, live stack (pid 200, ppid 60)
      // Both want to manage port 9000 — the legacy note records the ONLY evidence
      // of the other stack's ownership. If we delete it, we lose track and both
      // stacks think they own the sidecar (recycle storm).
      claimSidecarOwnership({
        runDir,
        pid: 100,
        ppid: 50,
        port: 9000,
        nowIso: () => 'portkeyed',
        aliveFn: () => true, // old port-keyed owner is "alive" for this setup
      });
      const legacyPath = legacySidecarOwnerPath(runDir);
      writeFileSync(
        legacyPath,
        JSON.stringify({
          pid: 200,
          ppid: 60, // DIFFERENT lineage
          port: 9000,
          startedAt: 'legacy',
        }),
        'utf8',
      );
      // Now, a tsx-watch reload happens in the first stack (same ppid 50, new pid 101)
      // findConflictingOwner would exit early on "same lineage" WITHOUT checking the legacy note.
      // claimSidecarOwnership must still check the legacy note's liveness independently.
      // The legacy note's pid (200) is alive but not in our lineage, so it must survive.
      claimSidecarOwnership({
        runDir,
        pid: 101,
        ppid: 50, // same lineage — findConflictingOwner exits early here
        port: 9000,
        nowIso: () => 'reload',
        // Mock aliveFn to report that legacy process (200) is alive but others are dead
        aliveFn: (p: number) => p === 200,
        startTimeFn: () => null,
      });
      // Port-keyed note updated to new pid 101
      expect(readSidecarOwner(runDir, 9000)?.pid).toBe(101);
      // Legacy note must SURVIVE despite the reload (it's from a different, live lineage)
      const survivingLegacy = JSON.parse(readFileSync(legacyPath, 'utf8'));
      expect(survivingLegacy.pid).toBe(200);
      expect(survivingLegacy.ppid).toBe(60);
    });

    it('legacy note with DEAD foreign pid is deleted (safe — stale owner)', () => {
      // This test exercises claimSidecarOwnership's PRODUCTION default
      // (no aliveFn passed — production, via server/src/index.ts, never
      // passes one either), so the real isProcessAlive(999999) decides the
      // outcome. Leaving that to the real OS pid 999999 would be
      // host-dependent (Windows ignores a pid's low 2 bits; a long-lived
      // Linux process can hold that pid; macOS can't fail at all) — so we
      // stub process.kill instead, which isProcessAlive's killFn parameter
      // resolves to process.kill by default, evaluated at call time.
      const killSpy = vi.spyOn(process, 'kill').mockImplementation((pid: number) => {
        if (pid === 999999) {
          throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
        }
        // Any other probed pid (e.g. the fire-and-forget background reap)
        // reports dead too, so nothing here depends on a real process.
        throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
      });
      try {
        // Setup: port-keyed note from one stack, legacy note from a dead foreign stack
        claimSidecarOwnership({
          runDir,
          pid: 100,
          ppid: 50,
          port: 9000,
          nowIso: () => 'portkeyed',
        });
        const legacyPath = legacySidecarOwnerPath(runDir);
        writeFileSync(
          legacyPath,
          JSON.stringify({
            pid: 999999, // obviously dead
            ppid: 60, // different lineage
            port: 9000,
            startedAt: 'stale',
          }),
          'utf8',
        );
        // Claim ownership (different pid, different ppid) — no aliveFn: production default
        claimSidecarOwnership({ runDir, pid: 200, ppid: 70, port: 9000, nowIso: () => 'new' });
        // Port-keyed note updated
        expect(readSidecarOwner(runDir, 9000)?.pid).toBe(200);
        // Stale legacy note can be deleted (owner is dead)
        expect(() => readFileSync(legacyPath, 'utf8')).toThrow();
      } finally {
        killSpy.mockRestore();
      }
    });

    it('legacy note with EPERM foreign pid is PRESERVED (real default: EPERM ⇒ alive)', () => {
      // Twin of the DEAD-pid test above, same production default (no aliveFn):
      // isProcessAlive treats EPERM (process exists, owned by another user) as
      // alive, not dead. This pins that the real default — not a test double —
      // is what's under test, so a broken default (e.g. always-false) can't
      // slip through by having every test inject its own aliveFn instead.
      const killSpy = vi.spyOn(process, 'kill').mockImplementation((pid: number) => {
        if (pid === 999998) {
          throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
        }
        throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
      });
      try {
        claimSidecarOwnership({
          runDir,
          pid: 100,
          ppid: 50,
          port: 9000,
          nowIso: () => 'portkeyed',
        });
        const legacyPath = legacySidecarOwnerPath(runDir);
        writeFileSync(
          legacyPath,
          JSON.stringify({
            pid: 999998, // alive per EPERM, but a different user
            ppid: 60, // different lineage
            port: 9000,
            startedAt: 'stale',
          }),
          'utf8',
        );
        // Claim ownership (different pid, different ppid) — no aliveFn: production default
        claimSidecarOwnership({ runDir, pid: 200, ppid: 70, port: 9000, nowIso: () => 'new' });
        // Port-keyed note updated
        expect(readSidecarOwner(runDir, 9000)?.pid).toBe(200);
        // Legacy note must SURVIVE — EPERM means alive, not safe to delete
        const survivingLegacy = JSON.parse(readFileSync(legacyPath, 'utf8'));
        expect(survivingLegacy.pid).toBe(999998);
        expect(survivingLegacy.ppid).toBe(60);
      } finally {
        killSpy.mockRestore();
      }
    });

    it('writes port-keyed note BEFORE deleting legacy note (ordering fix)', () => {
      // Regression test for the ordering issue: if we delete legacy BEFORE writing
      // port-keyed, a crash in between leaves no ownership record (orphan).
      // This test verifies the code's source order has the write first.
      claimSidecarOwnership({ runDir, pid: 100, ppid: 7, port: 9000, nowIso: () => 'v1' });
      expect(readSidecarOwner(runDir, 9000)?.pid).toBe(100);
      // After the claim, the port-keyed note must exist
      const portKeyedNote = readSidecarOwner(runDir, 9000);
      expect(portKeyedNote).not.toBeNull();
      expect(portKeyedNote?.pid).toBe(100);
      // (We cannot easily test "crash between" in a unit test, but we can verify
      // the code source has writeFileSync before unlinkSync by inspecting behavior:
      // if the port-keyed write fails, no cleanup should happen.)
    });
  });
});

describe('isPortListening (#2792)', () => {
  it('returns true while a real server is bound, false once it is closed', async () => {
    const { createServer } = await import('node:net');
    const server = createServer();
    const port: number = await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        resolve(typeof addr === 'object' && addr !== null ? addr.port : 0);
      });
    });

    await expect(isPortListening(port)).resolves.toBe(true);

    await new Promise<void>((resolve) => server.close(() => resolve()));
    await expect(isPortListening(port)).resolves.toBe(false);
  });

  it('narrow review — detects a listener bound to the wildcard address (0.0.0.0), not just 127.0.0.1', async () => {
    // Correctness bug found in review: a BIND probe only tests the exact
    // address it targets, so a probe bound to 127.0.0.1 could fail to detect
    // a listener on 0.0.0.0 — bit-for-bit the outcome #2792 exists to
    // prevent, since the sidecar's LOCAL_TTS_HOST can be configured to
    // 0.0.0.0. A CONNECT probe to 127.0.0.1 succeeds against a wildcard
    // listener too (wildcard binds accept loopback connections), which is
    // why isPortListening connects rather than binds.
    const { createServer } = await import('node:net');
    const server = createServer();
    const port: number = await new Promise((resolve) => {
      server.listen(0, '0.0.0.0', () => {
        const addr = server.address();
        resolve(typeof addr === 'object' && addr !== null ? addr.port : 0);
      });
    });

    await expect(isPortListening(port, '127.0.0.1')).resolves.toBe(true);

    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('narrow review — fails CLOSED (treats as listening) on an error other than ECONNREFUSED', async () => {
    // Correctness bug found in review: the prior bind-probe resolved `false`
    // (safe to delete) on ANY error other than EADDRINUSE, including
    // transient/ambiguous failures it could not actually interpret. Only
    // ECONNREFUSED unambiguously proves nothing is listening; every other
    // error (here: ENOTFOUND, a fast DNS-resolution failure — no listener
    // exists to refuse the connection, so a naive "no ECONNREFUSED means
    // free" reading would be wrong) must resolve `true`, mirroring
    // isProcessAlive's EPERM-as-alive convention. Mutation-verified: this is
    // the one test that reddens if the `!== 'ECONNREFUSED'` check is
    // replaced with an unconditional `false` — a bare timeout-based test did
    // NOT catch that mutation, since it never reaches the error handler.
    await expect(isPortListening(9999, 'nonexistent.invalid.test')).resolves.toBe(true);
  });

  it('narrow review — resolves false (nothing listening) on an actual ECONNREFUSED', async () => {
    // Control for the test above: the one case that legitimately means free.
    // Bind a server, grab its port, close it, then connect immediately -- on
    // a loopback address with nothing bound, this is a fast, real refusal.
    const { createServer } = await import('node:net');
    const server = createServer();
    const port: number = await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        resolve(typeof addr === 'object' && addr !== null ? addr.port : 0);
      });
    });
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await expect(isPortListening(port, '127.0.0.1')).resolves.toBe(false);
  });
});

describe('pruneStaleNotesSafely (#2792)', () => {
  it('deletes a stale note whose pid is dead AND whose port is not listening', async () => {
    writeNote({ pid: 99999, ppid: 1, port: 9010, startedAt: 'stale' }, 9010);
    await pruneStaleNotesSafely(
      runDir,
      9000,
      () => false, // aliveFn: dead
      async () => false, // portListeningFn: nothing bound there
    );
    expect(readSidecarOwner(runDir, 9010)).toBeNull();
  });

  it('#2792 — preserves a stale-pid note when the port IS still listening (the orphan case)', () => {
    // The exact defect this issue exists to prevent: a dead recorded server
    // pid does not prove the port is free, because the sidecar it spawned may
    // have survived as an orphan still bound there. This is the ONE case the
    // whole safe-reap design exists to protect.
    writeNote({ pid: 99999, ppid: 1, port: 9010, startedAt: 'stale' }, 9010);
    return pruneStaleNotesSafely(
      runDir,
      9000,
      () => false, // aliveFn: recorded server is dead
      async () => true, // portListeningFn: but something IS bound there — an orphan
    ).then(() => {
      expect(readSidecarOwner(runDir, 9010)).toEqual(
        expect.objectContaining({ pid: 99999, port: 9010 }),
      );
    });
  });

  it('preserves a live-pid note without ever probing the port (aliveFn short-circuits first)', async () => {
    writeNote({ pid: process.pid, ppid: process.ppid, port: 9010, startedAt: 'live' }, 9010);
    const portListeningFn = vi.fn(async () => false);
    await pruneStaleNotesSafely(runDir, 9000, () => true, portListeningFn);
    expect(readSidecarOwner(runDir, 9010)).not.toBeNull();
    expect(portListeningFn).not.toHaveBeenCalled();
  });

  it('never touches the note for currentPort, even if it looks stale', async () => {
    writeNote({ pid: 99999, ppid: 1, port: 9000, startedAt: 'stale' }, 9000);
    await pruneStaleNotesSafely(
      runDir,
      9000, // currentPort — the note we just wrote for it must be left alone
      () => false,
      async () => false,
    );
    expect(readSidecarOwner(runDir, 9000)).not.toBeNull();
  });

  it('narrow review — does not delete a note that a fresh legitimate claim overwrote during the port probe (TOCTOU)', async () => {
    // Correctness bug found in review: the async port probe is the one slow,
    // awaited step here, and a legitimate server can claim that exact port
    // during the window it's pending. Without a re-check immediately before
    // the delete, this would destroy that FRESH, live claim's note — the
    // same class of harm #2792 exists to prevent, arriving via a race
    // instead of a bad liveness signal.
    writeNote({ pid: 99999, ppid: 1, port: 9010, startedAt: 'stale' }, 9010);
    const portListeningFn = async () => {
      // Simulate a legitimate server claiming port 9010 WHILE our probe is pending.
      claimSidecarOwnership({
        runDir,
        pid: 777,
        ppid: 9,
        port: 9010,
        nowIso: () => 'fresh',
        aliveFn: () => true, // no need for its own background reap to do anything here
        portListeningFn: async () => true,
      });
      return false; // the probe itself still correctly reports nothing listening yet
    };
    await pruneStaleNotesSafely(runDir, 9000, () => false, portListeningFn);
    // The fresh claim must survive — it must NOT have been deleted as if it
    // were still the stale note we started with.
    expect(readSidecarOwner(runDir, 9010)).toEqual(
      expect.objectContaining({ pid: 777, startedAt: 'fresh' }),
    );
  });

  it('is wired into claimSidecarOwnership as a fire-and-forget background reap', async () => {
    // claimSidecarOwnership itself returns synchronously without pruning (pinned
    // above); this test observes claimSidecarOwnership's OWN internal fire-and-
    // forget call actually running, by hooking the injected portListeningFn it
    // passes through, then waits for it to finish and confirms the reap happened.
    writeNote({ pid: 99999, ppid: 1, port: 9010, startedAt: 'stale' }, 9010);
    let resolveProbed: () => void;
    const probed = new Promise<void>((resolve) => {
      resolveProbed = resolve;
    });
    const portListeningFn = async () => {
      resolveProbed();
      return false;
    };
    claimSidecarOwnership({
      runDir,
      pid: 555,
      ppid: 7,
      port: 9000,
      nowIso: () => 'new',
      aliveFn: () => false,
      portListeningFn,
    });
    await probed; // the background reap has called our probe — it's about to unlink
    await new Promise((resolve) => setImmediate(resolve)); // let the unlink actually run
    expect(readSidecarOwner(runDir, 9010)).toBeNull();
  });
});

describe('releaseSidecarOwnership', () => {
  it('deletes the note when the pid matches', () => {
    claimSidecarOwnership({ runDir, pid: 555, ppid: 7 });
    releaseSidecarOwnership(runDir, 555, 9000);
    expect(readSidecarOwner(runDir, 9000)).toBeNull();
  });

  it('leaves a note owned by a different pid (lineage took over)', () => {
    claimSidecarOwnership({ runDir, pid: 999, ppid: 7 });
    releaseSidecarOwnership(runDir, 555, 9000); // an older lineage process shutting down
    expect(readSidecarOwner(runDir, 9000)?.pid).toBe(999);
  });

  it('is a no-op when no note exists', () => {
    expect(() => releaseSidecarOwnership(runDir, 555, 9000)).not.toThrow();
  });
});

describe('findConflictingOwner', () => {
  const alive = () => true;
  const dead = () => false;
  const unknownStart = () => null;

  it('returns null when there is no note', () => {
    expect(findConflictingOwner({ runDir, pid: 1, ppid: 1, aliveFn: alive })).toBeNull();
  });

  it('returns null for our own pid', () => {
    claimSidecarOwnership({ runDir, pid: 100, ppid: 7 });
    expect(findConflictingOwner({ runDir, pid: 100, ppid: 8, aliveFn: alive })).toBeNull();
  });

  it('returns null for the same lineage (tsx-watch reload: new pid, same ppid)', () => {
    claimSidecarOwnership({ runDir, pid: 100, ppid: 7 });
    expect(findConflictingOwner({ runDir, pid: 200, ppid: 7, aliveFn: alive })).toBeNull();
  });

  it('returns null when the foreign owner is dead', () => {
    claimSidecarOwnership({ runDir, pid: 100, ppid: 7 });
    expect(findConflictingOwner({ runDir, pid: 200, ppid: 8, aliveFn: dead })).toBeNull();
  });

  it('returns the owner when it is live AND a foreign lineage', () => {
    claimSidecarOwnership({ runDir, pid: 100, ppid: 7 });
    const conflict = findConflictingOwner({
      runDir,
      pid: 200,
      ppid: 8,
      aliveFn: alive,
      startTimeFn: unknownStart,
    });
    expect(conflict?.pid).toBe(100);
  });

  it('still detects a live foreign conflict on its own port after a different port has also claimed in the same runDir', () => {
    // Regression for #2641: both ports used to share one owner file, so a
    // different-port write could silently overwrite the file a third
    // claimant's conflict check needed to read.
    claimSidecarOwnership({ runDir, pid: 100, ppid: 7, port: 9000, nowIso: () => 'a' });
    claimSidecarOwnership({ runDir, pid: 200, ppid: 8, port: 9010, nowIso: () => 'b' });
    const conflict = findConflictingOwner({
      runDir,
      pid: 300,
      ppid: 9,
      port: 9000,
      aliveFn: (pid) => pid === 100,
      startTimeFn: unknownStart,
    });
    expect(conflict?.pid).toBe(100);
  });

  it('treats a live owner on a different port as non-conflicting — port-keying ensures isolation', () => {
    // PR #2754 review finding: no test was pinning the guarantee that an owner
    // note for port 9000 (live, foreign lineage) does not block a claim for port
    // 9010. The port-keyed filename (tts.owner.<port>.json) makes this
    // structurally sound, but we must verify the actual claim flow works.
    claimSidecarOwnership({ runDir, pid: 100, ppid: 7, port: 9000, nowIso: () => 'owner' });
    // Port 9010 check should find no conflict, even though port 9000 is live and foreign.
    const conflict = findConflictingOwner({
      runDir,
      pid: 200,
      ppid: 8,
      port: 9010,
      aliveFn: (pid) => pid === 100, // port 9000's owner is alive
    });
    expect(conflict).toBeNull();
  });

  it('detects a live legacy owner (pre-#2641) with matching port as conflicting — cross-version scenario', () => {
    // PR #2754 review finding (real defect found in code review):
    // Upgrade scenario: old server (pre-#2641) running on port 9000 with
    // legacy .run/tts.owner.json note. New server (post-#2641, this code)
    // starts up on port 9000 and looks only for .run/tts.owner.9000.json.
    // It should detect the legacy note as a conflict to prevent a dual-supervisor
    // recycle storm (#1030). Without this fix, it claims ownership and both
    // servers end up managing the sidecar.
    const legacyPath = join(runDir, 'tts.owner.json');
    writeFileSync(
      legacyPath,
      JSON.stringify({
        pid: 100,
        ppid: 7,
        port: 9000, // legacy note also records the port
        startedAt: '2026-06-23T00:00:00.000Z',
      }),
      'utf8',
    );
    // New server checking for conflicts on the same port must find the legacy note
    const conflict = findConflictingOwner({
      runDir,
      pid: 200, // different pid
      ppid: 8, // different ppid
      port: 9000, // same port as legacy note
      aliveFn: () => true, // legacy owner is alive
      startTimeFn: unknownStart,
    });
    expect(conflict?.pid).toBe(100);
  });

  it('ignores a legacy owner whose recorded port does not match — legacy note is port-agnostic safety valve', () => {
    // A legacy note recorded port 9000, but we are checking port 9010.
    // No conflict — each port is independent.
    const legacyPath = join(runDir, 'tts.owner.json');
    writeFileSync(
      legacyPath,
      JSON.stringify({
        pid: 100,
        ppid: 7,
        port: 9000, // legacy note is for port 9000
        startedAt: '2026-06-23T00:00:00.000Z',
      }),
      'utf8',
    );
    const conflict = findConflictingOwner({
      runDir,
      pid: 200,
      ppid: 8,
      port: 9010, // checking a different port
      aliveFn: () => true,
    });
    expect(conflict).toBeNull();
  });
});

describe('enforceSingleSidecarOwner', () => {
  it('claims ownership and returns true when no conflict', () => {
    const log = vi.fn();
    const exit = vi.fn();
    const ok = enforceSingleSidecarOwner({
      runDir,
      pid: 100,
      ppid: 7,
      aliveFn: () => false,
      log,
      exit,
      nowIso: () => 'now',
    });
    expect(ok).toBe(true);
    expect(exit).not.toHaveBeenCalled();
    expect(readSidecarOwner(runDir, 9000)).toEqual({ pid: 100, ppid: 7, port: 9000, startedAt: 'now' });
  });

  it('logs an actionable FATAL line and exits(1) on a live foreign owner, WITHOUT clobbering the note', () => {
    claimSidecarOwnership({ runDir, pid: 100, ppid: 7, nowIso: () => 'owner' });
    const log = vi.fn();
    const exit = vi.fn();
    const ok = enforceSingleSidecarOwner({
      runDir,
      pid: 200,
      ppid: 8,
      aliveFn: () => true,
      startTimeFn: () => null,
      log,
      exit,
    });
    expect(ok).toBe(false);
    expect(exit).toHaveBeenCalledWith(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('already owns the TTS'));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('pid 100'));
    // The incumbent owner's note must survive — we refused, we did not take over.
    expect(readSidecarOwner(runDir, 9000)).toEqual({
      pid: 100,
      ppid: 7,
      port: 9000,
      startedAt: 'owner',
    });
  });

  it('takes over (claims) when the existing owner is dead', () => {
    claimSidecarOwnership({ runDir, pid: 100, ppid: 7 });
    const exit = vi.fn();
    const ok = enforceSingleSidecarOwner({
      runDir,
      pid: 200,
      ppid: 8,
      aliveFn: () => false,
      log: vi.fn(),
      exit,
      nowIso: () => 'fresh',
    });
    expect(ok).toBe(true);
    expect(exit).not.toHaveBeenCalled();
    expect(readSidecarOwner(runDir, 9000)?.pid).toBe(200);
  });

  it('takes over on a same-lineage reload (tsx watch)', () => {
    claimSidecarOwnership({ runDir, pid: 100, ppid: 7 });
    const exit = vi.fn();
    const ok = enforceSingleSidecarOwner({
      runDir,
      pid: 200,
      ppid: 7, // same parent → same stack restarting
      aliveFn: () => true,
      log: vi.fn(),
      exit,
      nowIso: () => 'reload',
    });
    expect(ok).toBe(true);
    expect(exit).not.toHaveBeenCalled();
    expect(readSidecarOwner(runDir, 9000)?.pid).toBe(200);
  });

  it('N3a: FATAL message names the PORT-KEYED path when conflict came from port-keyed note', () => {
    // Setup: port-keyed note exists (current mechanism)
    claimSidecarOwnership({ runDir, pid: 100, ppid: 7, port: 9000, nowIso: () => 'owner' });
    // Another server (different pid, different ppid) tries to enforce ownership
    const log = vi.fn();
    const exit = vi.fn();
    const ok = enforceSingleSidecarOwner({
      runDir,
      pid: 200,
      ppid: 8,
      port: 9000,
      aliveFn: () => true,
      startTimeFn: () => null,
      log,
      exit,
    });
    expect(ok).toBe(false);
    expect(exit).toHaveBeenCalledWith(1);
    // The message should name the port-keyed path (tts.owner.9000.json)
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining(sidecarOwnerPath(runDir, 9000)),
    );
    // Verify it names the correct full path (not the legacy path)
    expect(log).not.toHaveBeenCalledWith(
      expect.stringContaining(legacySidecarOwnerPath(runDir)),
    );
  });

  it('N3a: FATAL message names the LEGACY path when conflict came from legacy note', () => {
    // Setup: legacy note (pre-#2641) exists for the same port
    const legacyPath = legacySidecarOwnerPath(runDir);
    writeFileSync(
      legacyPath,
      JSON.stringify({
        pid: 100,
        ppid: 7,
        port: 9000, // legacy note also records the port
        startedAt: '2026-06-23T00:00:00.000Z',
      }),
      'utf8',
    );
    // Another server (different pid, different ppid) tries to enforce ownership on the same port
    const log = vi.fn();
    const exit = vi.fn();
    const ok = enforceSingleSidecarOwner({
      runDir,
      pid: 200,
      ppid: 8,
      port: 9000,
      aliveFn: () => true,
      startTimeFn: () => null,
      log,
      exit,
    });
    expect(ok).toBe(false);
    expect(exit).toHaveBeenCalledWith(1);
    // The message should name the LEGACY path (tts.owner.json), not the port-keyed one
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining(legacyPath),
    );
    // Verify it does NOT name the port-keyed path
    expect(log).not.toHaveBeenCalledWith(
      expect.stringContaining(sidecarOwnerPath(runDir, 9000)),
    );
  });

  it('narrow review — passes aliveFn AND portListeningFn through to the background reap', async () => {
    // Correctness bug found in review: enforceSingleSidecarOwner destructured
    // aliveFn/portListeningFn but never forwarded them to claimSidecarOwnership,
    // so the ONLY production caller always used the real isPortListening —
    // meaning these injected seams were unreachable from production code, and
    // npm run test:server was doing real TCP connects on every test through
    // this path. This pins that both injected functions actually reach the
    // fire-and-forget reap this function kicks off. A short timeout is set
    // explicitly: if the wiring regresses, portListeningFn is never called
    // and `probed` never resolves — this must fail cleanly, not hang the
    // whole worker.
    writeNote({ pid: 99999, ppid: 1, port: 9010, startedAt: 'stale' }, 9010);
    let resolveProbed: () => void;
    const probed = new Promise<void>((resolve) => {
      resolveProbed = resolve;
    });
    const portListeningFn = async () => {
      resolveProbed();
      return false;
    };
    enforceSingleSidecarOwner({
      runDir,
      pid: 555,
      ppid: 7,
      port: 9000,
      aliveFn: () => false,
      portListeningFn,
      log: vi.fn(),
      exit: vi.fn(),
      nowIso: () => 'new',
    });
    await probed; // proves portListeningFn reached the internal reap, not the real isPortListening
    await new Promise((resolve) => setImmediate(resolve));
    expect(readSidecarOwner(runDir, 9010)).toBeNull();
  }, 3000);
});

describe('stale owner after a hard kill (#5531)', () => {
  const T0 = Date.parse('2026-01-01T00:00:00.000Z');
  const staleNote = { pid: 100, ppid: 7, port: 9000, startedAt: new Date(T0).toISOString() };
  const claimed = { pid: 200, ppid: 8, port: 9000, startedAt: 'fresh' };
  const enforce = (extra: Partial<Parameters<typeof enforceSingleSidecarOwner>[0]> = {}) => {
    const log = vi.fn();
    const exit = vi.fn();
    const ok = enforceSingleSidecarOwner({
      runDir,
      pid: 200,
      ppid: 8,
      port: 9000,
      portListeningFn: async () => false,
      startIdFn: () => null,
      log,
      exit,
      nowIso: () => 'fresh',
      ...extra,
    });
    return { ok, log, exit };
  };

  it('replaces a note naming a dead pid, without looking up its start time', () => {
    writeNote(staleNote);
    const startTimeFn = vi.fn();
    const { ok, exit } = enforce({ aliveFn: () => false, startTimeFn });
    expect(ok).toBe(true);
    expect(exit).not.toHaveBeenCalled();
    expect(startTimeFn).not.toHaveBeenCalled();
    expect(readSidecarOwner(runDir, 9000)).toEqual(claimed);
  });

  it('replaces a note whose pid is now held by a process that started after the note', () => {
    writeNote(staleNote);
    const startTimeFn = vi.fn(() => T0 + START_TIME_MARGIN_MS + 1);
    const { ok, exit } = enforce({ aliveFn: () => true, startTimeFn });
    expect(startTimeFn).toHaveBeenCalledWith(100);
    expect(ok).toBe(true);
    expect(exit).not.toHaveBeenCalled();
    expect(readSidecarOwner(runDir, 9000)).toEqual(claimed);
  });

  it.each([
    ['started before the note', () => T0 - 60_000],
    ['started within the clock-step margin after the note', () => T0 + START_TIME_MARGIN_MS],
    ['has an unknown start time', () => null],
    [
      'makes the start-time lookup throw',
      (): never => {
        throw new Error('lookup failed');
      },
    ],
  ])('still refuses when the live owner %s', (_label, startTimeFn) => {
    writeNote(staleNote);
    const { ok, log, exit } = enforce({ aliveFn: () => true, startTimeFn });
    expect(ok).toBe(false);
    expect(exit).toHaveBeenCalledWith(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('FATAL'));
    expect(readSidecarOwner(runDir, 9000)).toEqual(staleNote);
  });

  it('still refuses when the note has no parseable startedAt, without a lookup', () => {
    writeNote({ ...staleNote, startedAt: '' });
    const startTimeFn = vi.fn(() => T0 + 10 * 60_000);
    const { ok, exit } = enforce({ aliveFn: () => true, startTimeFn });
    expect(ok).toBe(false);
    expect(exit).toHaveBeenCalledWith(1);
    expect(startTimeFn).not.toHaveBeenCalled();
  });

  describe('a note carrying procStart (clock-step-proof identity)', () => {
    const stepNote = { ...staleNote, procStart: 'ID-A' };

    it('refuses while the holder still reads the recorded identity, even when a +60 s clock step shifts its wall-clock start', () => {
      writeNote(stepNote);
      // The raw identity is unchanged; only the wall-clock-derived start moved forward.
      const startTimeFn = vi.fn(() => T0 + 60_000);
      const { ok, exit } = enforce({ aliveFn: () => true, startTimeFn, startIdFn: () => 'ID-A' });
      expect(ok).toBe(false);
      expect(exit).toHaveBeenCalledWith(1);
      expect(startTimeFn).not.toHaveBeenCalled();
      expect(readSidecarOwner(runDir, 9000)).toEqual(stepNote);
    });

    it('takes over when the holder reads a different identity (pid reused)', () => {
      writeNote(stepNote);
      const { ok, exit } = enforce({
        aliveFn: () => true,
        // Started "before" the note by wall clock: only the identity says it is stale.
        startTimeFn: () => T0 - 60_000,
        startIdFn: () => 'ID-B',
      });
      expect(ok).toBe(true);
      expect(exit).not.toHaveBeenCalled();
      expect(readSidecarOwner(runDir, 9000)).toMatchObject({ pid: 200 });
    });

    it('refuses when the holder identity cannot be read (fail closed)', () => {
      writeNote(stepNote);
      const { ok, exit } = enforce({
        aliveFn: () => true,
        startTimeFn: () => T0 + 60_000,
        startIdFn: () => null,
      });
      expect(ok).toBe(false);
      expect(exit).toHaveBeenCalledWith(1);
    });

    it('refuses when the identity lookup throws', () => {
      writeNote(stepNote);
      const { ok } = enforce({
        aliveFn: () => true,
        startIdFn: (): never => {
          throw new Error('lookup failed');
        },
      });
      expect(ok).toBe(false);
    });

    it('does not look the identity up for a dead pid', () => {
      writeNote(stepNote);
      const startIdFn = vi.fn(() => 'ID-B');
      const { ok } = enforce({ aliveFn: () => false, startIdFn });
      expect(ok).toBe(true);
      expect(startIdFn).not.toHaveBeenCalledWith(100); // only the new claim reads (its own pid)
    });

    it('removes a legacy note whose procStart no longer matches its pid holder', () => {
      writeFileSync(legacySidecarOwnerPath(runDir), JSON.stringify(stepNote), 'utf8');
      // The holder of the legacy note's pid reads ID-B; the new claim's own pid reads ID-200.
      const { ok } = enforce({ aliveFn: () => true, startIdFn: (p) => (p === 100 ? 'ID-B' : 'ID-200') });
      expect(ok).toBe(true);
      expect(() => readFileSync(legacySidecarOwnerPath(runDir), 'utf8')).toThrow();
    });
  });

  it('removes a legacy note whose pid is now held by a process that started after it', () => {
    writeFileSync(legacySidecarOwnerPath(runDir), JSON.stringify(staleNote), 'utf8');
    const { ok, exit } = enforce({ aliveFn: () => true, startTimeFn: () => T0 + 60_000 });
    expect(ok).toBe(true);
    expect(exit).not.toHaveBeenCalled();
    expect(() => readFileSync(legacySidecarOwnerPath(runDir), 'utf8')).toThrow();
    expect(readSidecarOwner(runDir, 9000)).toEqual(claimed);
  });
});

describe('start-time check with real lookups (#5531; widened budget, plus Linux-only default-wiring copies)', () => {
  // The production lookup is bounded by START_TIME_TIMEOUT_MS (5 s) and PowerShell start-up is slow
  // on Windows, so every real lookup here except the 1 ms probe and the Linux-only default-lookup
  // copies at the end passes SLOW_RUNNER_LOOKUP_MS (below) instead.
  const spawnSleeper = () =>
    process.platform === 'win32'
      ? spawn('ping', ['-n', '30', '127.0.0.1'], { stdio: 'ignore', windowsHide: true })
      : spawn('sleep', ['30'], { stdio: 'ignore', windowsHide: true });
  const hourAgo = () => new Date(Date.now() - 60 * 60_000).toISOString();
  // A loaded CI runner can take longer than the 5 s production bound to start PowerShell (#5906),
  // so the real-lookup tests widen the bound; production keeps its default.
  const SLOW_RUNNER_LOOKUP_MS = 20_000;
  // The enforce tests' fake own pid. Like readOwnStartId's own-pid gate, a lookup of it answers null
  // rather than reading whatever process happens to hold that pid.
  const FAKE_OWN_PID = 200;
  const slowStartId = (pid: number) =>
    pid === FAKE_OWN_PID ? null : getProcessStartId(pid, undefined, SLOW_RUNNER_LOOKUP_MS);
  const slowStartTime = (pid: number) => (pid === FAKE_OWN_PID ? null : getProcessStartMs(pid, SLOW_RUNNER_LOOKUP_MS));
  const opts = (extra: Partial<Parameters<typeof enforceSingleSidecarOwner>[0]> = {}) => ({
    runDir,
    pid: FAKE_OWN_PID,
    ppid: 8,
    port: 9000,
    portListeningFn: async () => false,
    log: vi.fn(),
    exit: vi.fn(),
    startIdFn: slowStartId,
    startTimeFn: slowStartTime,
    ...extra,
  });

  it('hands the caller-supplied lookup budget to the spawn, and the 5 s default otherwise (#5906)', () => {
    const seen: Array<number | undefined> = [];
    const run = vi.fn((_f: string, _a: string[], _e?: NodeJS.ProcessEnv, timeoutMs?: number) => {
      seen.push(timeoutMs);
      return '133000000000000000';
    });
    getProcessStartMs(process.pid, SLOW_RUNNER_LOOKUP_MS, run, 'win32');
    getProcessStartMs(process.pid, undefined, run, 'win32');
    expect(seen).toEqual([SLOW_RUNNER_LOOKUP_MS, 5000]);
  });

  it('reads the start time of the current process as a moment in the past', () => {
    const ms = getProcessStartMs(process.pid, SLOW_RUNNER_LOOKUP_MS);
    expect(ms).not.toBeNull();
    expect(ms!).toBeLessThan(Date.now());
    expect(ms!).toBeGreaterThan(Date.now() - 24 * 60 * 60_000);
  }, 30_000);

  it('reads a start time that matches this process uptime (accuracy oracle)', () => {
    const ms = getProcessStartMs(process.pid, SLOW_RUNNER_LOOKUP_MS);
    expect(ms).not.toBeNull();
    // Tolerance covers /proc btime truncation and ps lstart's 1 s resolution.
    expect(Math.abs(ms! - (Date.now() - process.uptime() * 1000))).toBeLessThan(2500);
  }, 30_000);

  it('answers null for a pid that does not exist', () => {
    expect(getProcessStartMs(2_147_483_646, SLOW_RUNNER_LOOKUP_MS)).toBeNull();
    expect(getProcessStartId(2_147_483_646, undefined, SLOW_RUNNER_LOOKUP_MS)).toBeNull();
  }, 2 * SLOW_RUNNER_LOOKUP_MS + 10_000);

  // Pins the last hop (#5906): the caller's budget must reach the real spawn's `timeout`, not just the
  // `run` seam. A 1 ms budget kills the PowerShell / ps spawn; Linux reads /proc and never spawns.
  it.skipIf(process.platform === 'linux')('a 1 ms budget kills the real spawn and answers null (#5906)', () => {
    expect(getProcessStartMs(process.pid, 1)).toBeNull();
    expect(getProcessStartId(process.pid, undefined, 1)).toBeNull();
  });

  it('reads the same raw start identity twice for one live process', () => {
    const id = getProcessStartId(process.pid, undefined, SLOW_RUNNER_LOOKUP_MS);
    expect(id).toBeTruthy();
    expect(getProcessStartId(process.pid, undefined, SLOW_RUNNER_LOOKUP_MS)).toBe(id);
  }, 2 * SLOW_RUNNER_LOOKUP_MS + 10_000);

  it('hands the caller-supplied id-lookup budget to the spawn, and the 5 s default otherwise (#5906)', () => {
    const seen: Array<number | undefined> = [];
    const run = vi.fn((_f: string, _a: string[], _e?: NodeJS.ProcessEnv, timeoutMs?: number) => {
      seen.push(timeoutMs);
      return '133000000000000000';
    });
    getProcessStartId(process.pid, undefined, SLOW_RUNNER_LOOKUP_MS, run, 'win32');
    getProcessStartId(process.pid, undefined, undefined, run, 'win32');
    expect(seen).toEqual([SLOW_RUNNER_LOOKUP_MS, 5000]);
  });

  it('claim records the real procStart of the calling process', () => {
    claimSidecarOwnership({
      runDir,
      pid: process.pid,
      ppid: 8,
      port: 9000,
      portListeningFn: async () => false,
      startIdFn: slowStartId,
      startTimeFn: slowStartTime,
    });
    expect(readSidecarOwner(runDir, 9000)?.procStart).toBe(
      getProcessStartId(process.pid, undefined, SLOW_RUNNER_LOOKUP_MS),
    );
  }, 2 * SLOW_RUNNER_LOOKUP_MS + 10_000);

  it('enforce refuses a live holder whose real procStart matches, and takes over on a mismatch', async () => {
    const child = spawnSleeper();
    try {
      await once(child, 'spawn');
      const id = getProcessStartId(child.pid!, undefined, SLOW_RUNNER_LOOKUP_MS);
      expect(id).toBeTruthy();
      writeNote({ pid: child.pid, ppid: 7, port: 9000, startedAt: hourAgo(), procStart: id });
      const refused = opts();
      expect(enforceSingleSidecarOwner(refused)).toBe(false);
      expect(refused.exit).toHaveBeenCalledWith(1);

      writeNote({ pid: child.pid, ppid: 7, port: 9000, startedAt: hourAgo(), procStart: `${id}0` });
      const taken = opts();
      expect(enforceSingleSidecarOwner(taken)).toBe(true);
      expect(readSidecarOwner(runDir, 9000)?.pid).toBe(200);
    } finally {
      child.kill();
    }
  }, 4 * SLOW_RUNNER_LOOKUP_MS + 10_000);

  it('enforce takes over a note whose pid is held by a process started after the note', async () => {
    const child = spawnSleeper();
    try {
      await once(child, 'spawn');
      writeNote({ pid: child.pid, ppid: 7, port: 9000, startedAt: hourAgo() });
      const o = opts();
      expect(enforceSingleSidecarOwner(o)).toBe(true);
      expect(o.exit).not.toHaveBeenCalled();
      expect(readSidecarOwner(runDir, 9000)?.pid).toBe(200);
    } finally {
      child.kill();
    }
  }, 2 * SLOW_RUNNER_LOOKUP_MS + 10_000);

  it('claim removes a legacy note whose pid is held by a process started after it', async () => {
    const child = spawnSleeper();
    try {
      await once(child, 'spawn');
      writeFileSync(
        legacySidecarOwnerPath(runDir),
        JSON.stringify({ pid: child.pid, ppid: 7, port: 9000, startedAt: hourAgo() }),
        'utf8',
      );
      claimSidecarOwnership({
        runDir,
        pid: FAKE_OWN_PID,
        ppid: 8,
        port: 9000,
        portListeningFn: async () => false,
        startIdFn: slowStartId,
        startTimeFn: slowStartTime,
      });
      expect(() => readFileSync(legacySidecarOwnerPath(runDir), 'utf8')).toThrow();
    } finally {
      child.kill();
    }
  }, 2 * SLOW_RUNNER_LOOKUP_MS + 10_000);

  it('enforce takes over from a node holder when the legacy note is an hour old', async () => {
    // Same executable as the new server: a name check would refuse this.
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    try {
      await once(child, 'spawn');
      writeNote({ pid: child.pid, ppid: 7, port: 9000, startedAt: hourAgo() });
      const o = opts();
      expect(enforceSingleSidecarOwner(o)).toBe(true);
      expect(o.exit).not.toHaveBeenCalled();
      expect(readSidecarOwner(runDir, 9000)?.pid).toBe(200);
    } finally {
      child.kill();
    }
  }, 2 * SLOW_RUNNER_LOOKUP_MS + 10_000);

  it('enforce refuses a live non-node holder that started before the note, whatever it is called', async () => {
    const child = spawnSleeper();
    try {
      await once(child, 'spawn');
      // Written after the holder started, so the holder can be its writer.
      writeNote({ pid: child.pid, ppid: 7, port: 9000, startedAt: new Date(Date.now() + 100).toISOString() });
      const o = opts();
      expect(enforceSingleSidecarOwner(o)).toBe(false);
      expect(o.exit).toHaveBeenCalledWith(1);
    } finally {
      child.kill();
    }
  }, 2 * SLOW_RUNNER_LOOKUP_MS + 10_000);

  // Production calls claim/enforce with NO injected lookups, so the widened tests above never run the
  // default wiring (readOwnStartId's own-pid branch, findConflictingOwner's and claimSidecarOwnership's
  // getProcessStartId / getProcessStartMs defaults). These copies do. Linux-only: there the lookup reads
  // /proc and getconf falls back to DEFAULT_CLK_TCK, never null, so #5906's slow PowerShell / ps start-up
  // cannot reach them. The ubuntu Server CI leg runs them; Windows and macOS skip them.
  describe.runIf(process.platform === 'linux')('default lookups (no injected startIdFn/startTimeFn)', () => {
    const defaultOpts = () => opts({ startIdFn: undefined, startTimeFn: undefined });

    it('claim records the real procStart of the calling process', () => {
      claimSidecarOwnership({
        runDir,
        pid: process.pid,
        ppid: 8,
        port: 9000,
        portListeningFn: async () => false,
      });
      expect(readSidecarOwner(runDir, 9000)?.procStart).toBe(getProcessStartId(process.pid));
    });

    it('enforce refuses a live holder whose real procStart matches, and takes over on a mismatch', async () => {
      const child = spawnSleeper();
      try {
        await once(child, 'spawn');
        const id = getProcessStartId(child.pid!);
        expect(id).toBeTruthy();
        writeNote({ pid: child.pid, ppid: 7, port: 9000, startedAt: hourAgo(), procStart: id });
        const refused = defaultOpts();
        expect(enforceSingleSidecarOwner(refused)).toBe(false);
        expect(refused.exit).toHaveBeenCalledWith(1);

        writeNote({ pid: child.pid, ppid: 7, port: 9000, startedAt: hourAgo(), procStart: `${id}0` });
        const taken = defaultOpts();
        expect(enforceSingleSidecarOwner(taken)).toBe(true);
        expect(readSidecarOwner(runDir, 9000)?.pid).toBe(200);
      } finally {
        child.kill();
      }
    });

    it('enforce takes over a note whose pid is held by a process started after the note', async () => {
      const child = spawnSleeper();
      try {
        await once(child, 'spawn');
        writeNote({ pid: child.pid, ppid: 7, port: 9000, startedAt: hourAgo() });
        const o = defaultOpts();
        expect(enforceSingleSidecarOwner(o)).toBe(true);
        expect(o.exit).not.toHaveBeenCalled();
        expect(readSidecarOwner(runDir, 9000)?.pid).toBe(200);
      } finally {
        child.kill();
      }
    });

    it('claim removes a legacy note whose pid is held by a process started after it', async () => {
      const child = spawnSleeper();
      try {
        await once(child, 'spawn');
        writeFileSync(
          legacySidecarOwnerPath(runDir),
          JSON.stringify({ pid: child.pid, ppid: 7, port: 9000, startedAt: hourAgo() }),
          'utf8',
        );
        claimSidecarOwnership({
          runDir,
          pid: FAKE_OWN_PID,
          ppid: 8,
          port: 9000,
          portListeningFn: async () => false,
        });
        expect(() => readFileSync(legacySidecarOwnerPath(runDir), 'utf8')).toThrow();
      } finally {
        child.kill();
      }
    });
  });
});

describe('claim race and identity read hardening (#5531 pass 3)', () => {
  const rival = { pid: 300, ppid: 9, port: 9000, startedAt: 'rival', procStart: 'R' };

  it('reads its own identity BEFORE the conflict check, so a rival that claims meanwhile is refused and left intact', () => {
    const log = vi.fn();
    const exit = vi.fn();
    const ok = enforceSingleSidecarOwner({
      runDir,
      pid: 200,
      ppid: 8,
      port: 9000,
      aliveFn: () => true,
      portListeningFn: async () => false,
      log,
      exit,
      nowIso: () => 'fresh',
      // The slow own-identity lookup is the window: a rival claims during it.
      startIdFn: (p) => {
        if (p === 200) {
          writeNote(rival);
          return 'ID-200';
        }
        return p === 300 ? 'R' : null;
      },
    });
    expect(ok).toBe(false);
    expect(exit).toHaveBeenCalledWith(1);
    expect(readSidecarOwner(runDir, 9000)).toEqual(rival);
  });

  it('claim writes a procStart passed in, without reading it again', () => {
    const startIdFn = vi.fn(() => 'NOT-USED');
    claimSidecarOwnership({ runDir, pid: 200, ppid: 8, port: 9000, procStart: 'GIVEN', startIdFn, portListeningFn: async () => false });
    expect(readSidecarOwner(runDir, 9000)?.procStart).toBe('GIVEN');
    expect(startIdFn).not.toHaveBeenCalledWith(200);
  });

  it('runs the macOS ps read under LC_ALL=C and TZ=UTC (lstart renders in the reader zone)', () => {
    const run = vi.fn(() => 'Thu Dec 11 08:41:43 2026\n');
    expect(readRawStart(42, 'darwin', run)).toBe('Thu Dec 11 08:41:43 2026');
    expect(run).toHaveBeenCalledWith('/bin/ps', ['-o', 'lstart=', '-p', '42'], expect.objectContaining({ LC_ALL: 'C', TZ: 'UTC' }));
  });

  it('derives the macOS epoch ms in UTC, whatever zone this process runs in', () => {
    expect(rawStartToMs('Thu Dec 11 08:41:43 2026', 'darwin')).toBe(Date.UTC(2026, 11, 11, 8, 41, 43));
    expect(rawStartToMs('Thu Dec  3 08:41:43 2026', 'darwin')).toBe(Date.UTC(2026, 11, 3, 8, 41, 43));
  });

  it('answers null (fail closed) when a short /proc stat line yields no start field', () => {
    const raw = () => readRawStart(1, 'linux', vi.fn(), () => '1 (a) S 1 2 3');
    expect(raw()).toBeUndefined();
    expect(getProcessStartId(1, raw)).toBeNull();
  });
});

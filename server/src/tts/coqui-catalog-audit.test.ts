/* Pure-function regression for the catalog auditor. The diff is what tells
   us — at server boot, not mid-chapter — when COQUI_PROFILE_VOICES has
   drifted ahead of the model's actual speaker manifest. */

import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  diffCatalogAgainstModel,
  getLastCatalogAuditOutcome,
  runCatalogAudit,
} from './coqui-catalog-audit.js';
import { COQUI_PROFILE_VOICES } from './voice-mapping.js';

/** Flatten all catalog speakers into a single set for test setup. */
function allCatalogNames(): Set<string> {
  const out = new Set<string>();
  for (const options of Object.values(COQUI_PROFILE_VOICES)) {
    for (const n of options) out.add(n);
  }
  return out;
}

describe('diffCatalogAgainstModel', () => {
  it('flags every catalog name as invalid when the model has none of them', () => {
    const audit = diffCatalogAgainstModel(['Random Person', 'Another One'], 'http://test/');
    /* Every option in every profile is invalid → all profiles degraded. */
    expect(audit.invalidInCatalog).toHaveLength(allCatalogNames().size);
    expect(audit.validInCatalog).toEqual([]);
    expect(audit.degradedProfiles.length).toBeGreaterThan(0);
    expect(audit.healthyProfiles).toEqual([]);
    /* Both model speakers are unused. */
    expect(audit.unusedInModel.sort()).toEqual(['Another One', 'Random Person']);
  });

  it('reports a clean audit when the model has every catalog name', () => {
    const speakers = [...allCatalogNames()];
    const audit = diffCatalogAgainstModel(speakers, 'http://test/');
    expect(audit.invalidInCatalog).toEqual([]);
    expect(audit.validInCatalog.sort()).toEqual([...allCatalogNames()].sort());
    expect(audit.degradedProfiles).toEqual([]);
    expect(audit.healthyProfiles.sort().length).toBe(Object.keys(COQUI_PROFILE_VOICES).length);
    expect(audit.unusedInModel).toEqual([]);
  });

  it('marks only the profiles whose options include an invalid name as degraded', () => {
    /* Remove exactly one name from the model — say the first option of
       narrator-cool — and confirm only that profile flips to degraded. */
    const dropped = COQUI_PROFILE_VOICES['narrator-cool'][0];
    const speakers = [...allCatalogNames()].filter((n) => n !== dropped);
    const audit = diffCatalogAgainstModel(speakers, 'http://test/');

    expect(audit.invalidInCatalog).toEqual([dropped]);
    expect(audit.degradedProfiles).toEqual(['narrator-cool']);
    /* Every other profile is healthy. */
    const allProfiles = Object.keys(COQUI_PROFILE_VOICES);
    const healthyExpected = allProfiles.filter((p) => p !== 'narrator-cool').sort();
    expect(audit.healthyProfiles).toEqual(healthyExpected);
  });

  it('surfaces model speakers that exist but are unused by the catalog', () => {
    const speakers = [...allCatalogNames(), 'Bonus Speaker A', 'Bonus Speaker B'];
    const audit = diffCatalogAgainstModel(speakers, 'http://test/');
    expect(audit.unusedInModel.sort()).toEqual(['Bonus Speaker A', 'Bonus Speaker B']);
  });

  it('captures the sidecar url so the cached audit knows where it came from', () => {
    const audit = diffCatalogAgainstModel(['x'], 'http://my-sidecar:9000');
    expect(audit.sidecarUrl).toBe('http://my-sidecar:9000');
    expect(audit.ranAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
});

describe('runCatalogAudit reachability reporting (#4976)', () => {
  const opts = { sidecarUrl: 'http://test', maxAttempts: 3, attemptDelayMs: 0, probeTimeoutMs: 50 };
  const okEmpty = () =>
    new Response(JSON.stringify({ coqui: [], kokoro: ['af_heart'] }), { status: 200 });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function spies() {
    return {
      warn: vi.spyOn(console, 'warn').mockImplementation(() => {}),
      log: vi.spyOn(console, 'log').mockImplementation(() => {}),
    };
  }

  it('does not claim the sidecar is unreachable when it answers with an empty coqui list', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => okEmpty()),
    );
    const { warn, log } = spies();
    expect(await runCatalogAudit(opts)).toBeNull();
    expect(warn).not.toHaveBeenCalled();
    const lines = log.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('[tts:catalog-audit]') && l.includes('not loaded'))).toBe(
      true,
    );
    expect(lines.some((l) => l.includes('Could not reach'))).toBe(false);
  });

  it('warns "Could not reach" when every attempt fails to connect', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    );
    const { warn } = spies();
    expect(await runCatalogAudit(opts)).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Could not reach'));
  });

  it('warns "Could not reach" when every attempt gets a non-OK response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('x', { status: 503 })),
    );
    const { warn } = spies();
    expect(await runCatalogAudit(opts)).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Could not reach'));
  });

  it('words the unreachable warning by window length: "within Ns" when polling, none for a one-shot', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    );
    const { warn } = spies();
    /* Boot-path shape: a real window (maxAttempts x attemptDelayMs). */
    await runCatalogAudit({ ...opts, maxAttempts: 1, attemptDelayMs: 120_000 });
    expect(warn.mock.calls[0][0]).toContain('within 120s');
    /* The retry route lives on the Node server, not the sidecar: name it without a host. */
    expect(warn.mock.calls[0][0]).toContain('request GET /api/sidecar/catalog-audit');
    expect(warn.mock.calls[0][0]).not.toContain('curl');
    expect(warn.mock.calls[0][0]).not.toContain('http://test/api');
    /* The route's one-shot call: zero delay, so no "within 0s". */
    warn.mockClear();
    await runCatalogAudit({ ...opts, maxAttempts: 1, attemptDelayMs: 0 });
    expect(warn.mock.calls[0][0]).toContain('Could not reach http://test/speakers');
    expect(warn.mock.calls[0][0]).not.toContain('within');
  });

  it('records the last run outcome so the route can tell the two nulls apart', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => okEmpty()),
    );
    spies();
    await runCatalogAudit({ ...opts, maxAttempts: 1 });
    expect(getLastCatalogAuditOutcome()).toBe('model-not-loaded');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    );
    await runCatalogAudit({ ...opts, maxAttempts: 1 });
    expect(getLastCatalogAuditOutcome()).toBe('unreachable');
  });

  it('reports reachable when early attempts are refused and later ones answer OK-empty (real boot order)', async () => {
    /* index.ts starts the audit before the sidecar is spawned. */
    let n = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        if (++n <= 2) throw new Error('ECONNREFUSED');
        return okEmpty();
      }),
    );
    const { warn, log } = spies();
    expect(await runCatalogAudit({ ...opts, maxAttempts: 5 })).toBeNull();
    expect(warn).not.toHaveBeenCalled();
    const lines = log.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('not loaded'))).toBe(true);
    expect(lines.some((l) => l.includes('Could not reach'))).toBe(false);
  });

  it('warns when the sidecar answered early but is unreachable on the final attempt', async () => {
    let n = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        if (++n < opts.maxAttempts) return okEmpty();
        throw new Error('ECONNREFUSED');
      }),
    );
    const { warn } = spies();
    expect(await runCatalogAudit(opts)).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Could not reach'));
  });
});

/* api.config.test.ts — covers the /api/config mock round-trip.
   Imports the mock functions directly (bypassing the USE_MOCKS toggle,
   which is locked at api.ts import time). */

import { describe, it, expect, beforeEach } from 'vitest';
import {
  mockGetConfig,
  mockPutConfig,
  mockResetConfig,
  mockGetPrompt,
  mockPutPrompt,
  mockResetPrompt,
  mockRestartSidecar,
  _resetMockConfig,
} from './api';
import { knobsInGroup, KNOBS } from '../../server/src/config/registry';
import { PAIR_RULES } from '../../server/src/config/pair-rules';

/* #2270 — real registry keys standing in for the two retired UI-only
   fictions (a numeric knob with no registry equivalent, and a prompt key
   superseded by the six real isPrompt knobs): a numeric restart-sidecar
   knob for the round-trip/reset cases below, and one of those six real
   isPrompt knobs (registry.ts:1198-1248) for the prompt-fork cases. The
   default is read off KNOBS itself rather than hand-copied, so this file
   can't independently drift from the registry's own value. */
const MOCK_NUM_KEY = 'tts.qwen.codecChunkSize';
const MOCK_NUM_DEFAULT = KNOBS.find((k) => k.key === MOCK_NUM_KEY)!.default as number;
const MOCK_PROMPT_KEY = 'prompt.castDetection';

beforeEach(() => {
  _resetMockConfig();
});

describe('mockGetConfig', () => {
  it('returns groups, descriptors, and values', async () => {
    const result = await mockGetConfig();
    expect(result.groups.length).toBeGreaterThan(0);
    expect(result.descriptors.length).toBeGreaterThan(0);
    expect(typeof result.values).toBe('object');
    expect(result.restartPending).toBe(false);
  });

  it('returns at least 3 descriptors across representative types', async () => {
    const { descriptors } = await mockGetConfig();
    expect(descriptors.length).toBeGreaterThanOrEqual(3);
    const types = descriptors.map((d) => d.type);
    expect(types).toContain('integer');
    expect(types).toContain('boolean');
  });

  it('each descriptor has a matching entry in values', async () => {
    const { descriptors, values } = await mockGetConfig();
    for (const d of descriptors) {
      expect(values).toHaveProperty(d.key);
    }
  });
});

describe('mockPutConfig round-trip', () => {
  it('updates a numeric knob and reflects it in values', async () => {
    const putResult = await mockPutConfig({ [MOCK_NUM_KEY]: 16000 });
    expect(putResult.ok).toBe(true);
    expect(putResult.applied).toContain(MOCK_NUM_KEY);
    expect(putResult.values[MOCK_NUM_KEY].effective).toBe(16000);
    expect(putResult.values[MOCK_NUM_KEY].overridden).toBe(true);
    expect(putResult.values[MOCK_NUM_KEY].source).toBe('override');
  });

  it('updates a boolean knob and reflects it in values', async () => {
    const putResult = await mockPutConfig({ 'qa.asr.enabled': true });
    expect(putResult.ok).toBe(true);
    expect(putResult.values['qa.asr.enabled'].effective).toBe(true);
    expect(putResult.values['qa.asr.enabled'].overridden).toBe(true);
  });

  it('persists the override so a subsequent getConfig reflects it', async () => {
    await mockPutConfig({ 'qa.seg.maxRerecords': 5 });
    const { values } = await mockGetConfig();
    expect(values['qa.seg.maxRerecords'].effective).toBe(5);
    expect(values['qa.seg.maxRerecords'].overridden).toBe(true);
  });
});

describe('mockPutConfig — qa.asr.device pattern validation (#2209)', () => {
  /* Mirrors the real PUT /api/config route's per-key pattern validation
     (server/src/config/registry.ts's qa.asr.device pattern, applied by
     resolver.ts's coerceAndValidate) — #2180's own "cuda1 typo" example,
     on the exact knob it names. Exercises the chain end-to-end: a rejected
     mock-mode save must be shaped exactly like realPutConfig's thrown
     Error so describeConfigSaveError (override-row.tsx) parses either one
     identically. */
  it('rejects an invalid device string with a 400-shaped error', async () => {
    await expect(mockPutConfig({ 'qa.asr.device': 'cuda1' })).rejects.toThrow(
      /^Config update failed \(400\): \{\u0022error\u0022:\u0022qa\.asr\.device: does not match the required shape/,
    );
  });

  it('does not persist the rejected value', async () => {
    await expect(mockPutConfig({ 'qa.asr.device': 'cuda1' })).rejects.toThrow();
    const { values } = await mockGetConfig();
    expect(values['qa.asr.device'].effective).toBe('cpu');
    expect(values['qa.asr.device'].overridden).toBe(false);
  });

  it.each(['cpu', 'auto', 'cuda', 'cuda:0', 'cuda:12', 'CUDA:1'])(
    'accepts %s',
    async (good) => {
      const result = await mockPutConfig({ 'qa.asr.device': good });
      expect(result.ok).toBe(true);
      expect(result.values['qa.asr.device'].effective).toBe(good);
    },
  );

  /* #2209 review — the pattern is checked against the TRIMMED value, but
     mockPutConfig used to persist the untrimmed original regardless, so a
     padded '  cuda:1  ' would validate and then round-trip its whitespace
     into the mock store. The real path (resolver.ts's coerceAndValidate)
     explicitly avoids this: `const s = knob.pattern ? raw_s.trim() : raw_s`
     persists the trimmed form. Same fidelity here now. */
  it('persists the TRIMMED form of a padded value, matching the real path', async () => {
    const result = await mockPutConfig({ 'qa.asr.device': '  cuda:1  ' });
    expect(result.ok).toBe(true);
    expect(result.values['qa.asr.device'].effective).toBe('cuda:1');

    const { values } = await mockGetConfig();
    expect(values['qa.asr.device'].effective).toBe('cuda:1');
  });
});

/* #2209 review B4 — mockAsrPairError (api.ts) mirrors the real
   ASR_DEVICE_COMPUTE_TYPE_RULE (server/src/config/pair-rules.ts). Every
   test below asserts the mock's thrown message is BYTE-IDENTICAL to
   calling the REAL rule directly — imported, not re-typed — so the mock
   can't quietly drift from the real wording the way the wrapper verb
   already had (B1). */
describe('mockPutConfig — cross-field pair rule (#2209 review B4)', () => {
  const realCheck = PAIR_RULES[0].check;

  it('rejects an unsupported device+computeType pair with the REAL rule message', async () => {
    const expected = realCheck({ 'qa.asr.device': 'cuda', 'qa.asr.computeType': 'int16' });
    expect(expected).not.toBeNull();
    await expect(
      mockPutConfig({ 'qa.asr.device': 'cuda', 'qa.asr.computeType': 'int16' }),
    ).rejects.toThrow(`Config update failed (400): ${JSON.stringify({ error: expected })}`);
  });

  it('rejects when only computeType is patched and the CURRENT device makes the pair invalid', async () => {
    // qa.asr.device defaults to 'cpu'; int16 isn't supported on cpu either
    // — the patch only touches computeType, but the route (and the mock)
    // must validate against the RESULTING effective pair, not the patch
    // in isolation.
    const expected = realCheck({ 'qa.asr.device': 'cpu', 'qa.asr.computeType': 'int16' });
    expect(expected).not.toBeNull();
    await expect(mockPutConfig({ 'qa.asr.computeType': 'int16' })).rejects.toThrow(
      `Config update failed (400): ${JSON.stringify({ error: expected })}`,
    );
  });

  it('accepts a supported pair', async () => {
    expect(realCheck({ 'qa.asr.device': 'cuda', 'qa.asr.computeType': 'float16' })).toBeNull();
    const result = await mockPutConfig({ 'qa.asr.device': 'cuda', 'qa.asr.computeType': 'float16' });
    expect(result.ok).toBe(true);
  });

  it('accepts a sentinel computeType regardless of device', async () => {
    expect(realCheck({ 'qa.asr.device': 'cuda', 'qa.asr.computeType': 'auto' })).toBeNull();
    const result = await mockPutConfig({ 'qa.asr.device': 'cuda', 'qa.asr.computeType': 'auto' });
    expect(result.ok).toBe(true);
  });

  it('does not run the pair check when the patch touches neither key', async () => {
    const result = await mockPutConfig({ [MOCK_NUM_KEY]: 16000 });
    expect(result.ok).toBe(true);
  });
});

describe('mockResetConfig round-trip', () => {
  it('resets a specific key back to its default', async () => {
    await mockPutConfig({ [MOCK_NUM_KEY]: 8000 });
    const afterPut = await mockGetConfig();
    expect(afterPut.values[MOCK_NUM_KEY].effective).toBe(8000);

    const resetResult = await mockResetConfig({ keys: [MOCK_NUM_KEY] });
    expect(resetResult.ok).toBe(true);
    expect(resetResult.values[MOCK_NUM_KEY].effective).toBe(MOCK_NUM_DEFAULT);
    expect(resetResult.values[MOCK_NUM_KEY].overridden).toBe(false);
    expect(resetResult.values[MOCK_NUM_KEY].source).toBe('default');
  });

  it('resets all keys when all:true', async () => {
    await mockPutConfig({ [MOCK_NUM_KEY]: 8000, 'qa.seg.maxRerecords': 7 });
    const resetResult = await mockResetConfig({ all: true });
    expect(resetResult.values[MOCK_NUM_KEY].effective).toBe(MOCK_NUM_DEFAULT);
    expect(resetResult.values['qa.seg.maxRerecords'].effective).toBe(2);
  });

  it('resets keys in a group', async () => {
    await mockPutConfig({ 'qa.asr.enabled': true, 'qa.seg.maxRerecords': 9 });
    /* #2270 review nit — override a key from an UNRELATED (analyzer-prompts)
       group too. Without this, MOCK_PROMPT_KEY's effective value equals its
       default either way, so a group reset that wrongly cleared EVERY key
       (not just the targeted group's) would still pass. Asserting the
       override SURVIVES is the isolation check that can actually fail. */
    await mockPutConfig({ [MOCK_PROMPT_KEY]: 'a forked prompt path' });
    const resetResult = await mockResetConfig({ group: 'qa-gates' });
    expect(resetResult.values['qa.asr.enabled'].effective).toBe(false);
    expect(resetResult.values['qa.seg.maxRerecords'].effective).toBe(2);
    expect(resetResult.values[MOCK_PROMPT_KEY].effective).toBe('a forked prompt path');
    expect(resetResult.values[MOCK_PROMPT_KEY].overridden).toBe(true);
  });
});

/* #2209 review B1/B4 — a reset never revalidates a per-key pattern (it
   always restores a key's own, trivially-valid default), so the
   cross-field pair rule is the ONLY way either the real or the mock reset
   route can fail at all. This is #2180's own regression shape, on the
   reset path specifically: PUT enforces the pair rule, but POST /reset
   shipped without it, so the Revert button could re-create the exact bad
   pair the save path had just refused, in two clicks (Refs #2180 on-box
   register: "the UI can no longer produce this state" — it still could,
   through Revert). */
describe('mockResetConfig — cross-field pair rule (#2209 review B4)', () => {
  const realCheck = PAIR_RULES[0].check;

  it('rejects a Revert that would re-create the exact bad pair the save path just refused', async () => {
    // A valid pair, set via two saves — mirrors a real user's two clicks.
    await mockPutConfig({ 'qa.asr.device': 'cuda' });
    await mockPutConfig({ 'qa.asr.computeType': 'float16' });

    // Reverting qa.asr.device alone clears it back to its default (cpu),
    // while qa.asr.computeType stays pinned at float16 — cpu+float16 is
    // exactly the bad pair PUT would have refused outright.
    const expected = realCheck({ 'qa.asr.device': 'cpu', 'qa.asr.computeType': 'float16' });
    expect(expected).not.toBeNull();
    await expect(mockResetConfig({ keys: ['qa.asr.device'] })).rejects.toThrow(
      `Config reset failed (400): ${JSON.stringify({ error: expected })}`,
    );
  });

  it('does not clear anything when the reset is rejected', async () => {
    await mockPutConfig({ 'qa.asr.device': 'cuda' });
    await mockPutConfig({ 'qa.asr.computeType': 'float16' });

    await expect(mockResetConfig({ keys: ['qa.asr.device'] })).rejects.toThrow();

    const { values } = await mockGetConfig();
    expect(values['qa.asr.device'].effective).toBe('cuda');
    expect(values['qa.asr.device'].overridden).toBe(true);
  });

  it('allows resetting BOTH pair-rule keys together — both defaults are a valid (sentinel) pair', async () => {
    await mockPutConfig({ 'qa.asr.device': 'cuda' });
    await mockPutConfig({ 'qa.asr.computeType': 'float16' });

    expect(realCheck({ 'qa.asr.device': 'cpu', 'qa.asr.computeType': 'sidecar-default' })).toBeNull();
    const result = await mockResetConfig({ keys: ['qa.asr.device', 'qa.asr.computeType'] });
    expect(result.ok).toBe(true);
    expect(result.values['qa.asr.device'].effective).toBe('cpu');
    expect(result.values['qa.asr.computeType'].effective).toBe('sidecar-default');
  });

  it('does not run the pair check when the reset touches neither key', async () => {
    await mockPutConfig({ [MOCK_NUM_KEY]: 8000 });
    const result = await mockResetConfig({ keys: [MOCK_NUM_KEY] });
    expect(result.ok).toBe(true);
  });
});

describe('_resetMockConfig', () => {
  it('resets tts.qwen.device back to its default after an override', async () => {
    await mockPutConfig({ 'tts.qwen.device': 'cuda' });
    const afterPut = await mockGetConfig();
    expect(afterPut.values['tts.qwen.device'].effective).toBe('cuda');

    _resetMockConfig();
    const afterReset = await mockGetConfig();
    expect(afterReset.values['tts.qwen.device'].effective).toBe('auto');
    expect(afterReset.values['tts.qwen.device'].overridden).toBe(false);
    expect(afterReset.values['tts.qwen.device'].source).toBe('default');
  });
});

describe('mockGetPrompt / mockPutPrompt / mockResetPrompt', () => {
  /* Seeded (via _resetMockConfig, beforeEach) with the mock prompt-content
     stand-in for MOCK_PROMPT_KEY — see api.ts's MOCK_PROMPTS comment. */
  const seededDefaultText = 'Detect every speaking character introduced or recurring in this chapter.';

  it('getPrompt returns the default state for a known prompt', async () => {
    const prompt = await mockGetPrompt(MOCK_PROMPT_KEY);
    expect(prompt.id).toBe(MOCK_PROMPT_KEY);
    expect(prompt.isForked).toBe(false);
    expect(prompt.text).toBe(prompt.defaultText);
  });

  it('putPrompt forks the prompt when text differs from default', async () => {
    const updated = await mockPutPrompt(MOCK_PROMPT_KEY, 'Custom attribution prompt');
    expect(updated.isForked).toBe(true);
    expect(updated.text).toBe('Custom attribution prompt');
    expect(updated.defaultText).toBe(seededDefaultText);
  });

  it('putPrompt then getPrompt reflects the forked state', async () => {
    await mockPutPrompt(MOCK_PROMPT_KEY, 'My custom prompt');
    const after = await mockGetPrompt(MOCK_PROMPT_KEY);
    expect(after.text).toBe('My custom prompt');
    expect(after.isForked).toBe(true);
  });

  it('resetPrompt reverts to default and clears isForked', async () => {
    await mockPutPrompt(MOCK_PROMPT_KEY, 'Custom text');
    const reset = await mockResetPrompt(MOCK_PROMPT_KEY);
    expect(reset.isForked).toBe(false);
    expect(reset.text).toBe(seededDefaultText);
  });
});

describe('mockRestartSidecar', () => {
  it('returns ok:true', async () => {
    const result = await mockRestartSidecar();
    expect(result.ok).toBe(true);
  });
});

describe('mock config parity with the server registry', () => {
  /* Regression guard for the #1743 drift: the capacity-admission cutover
     (#1737) deleted the weighted-semaphore knobs (gpu.concurrency /
     gpu.vramBudget / gpu.weight.* / gpu.safeCoexistMb) from the server
     registry.ts, but the hand-copied MOCK_CONFIG_DESCRIPTORS kept them and
     never gained gpu.reserveMb — so mock mode (and the §9 wiki screenshots
     captured from it) rendered retired knobs. Since #2259 the mock catalogue
     is projected straight from the registry (full parity, not a subset), so
     `groups` in the assertions below IS `REGISTRY_GROUPS` (same object
     references, not an independently-authored copy) — a "group blurb
     matches the registry" check would compare a string to itself and could
     never fail, so it was deleted; the key-mirror checks below still bite,
     because a mis-filtered/renamed group can still drop or add a key. */
  it('gpu-lifecycle descriptor keys mirror the registry group', async () => {
    const { descriptors } = await mockGetConfig();
    const mockKeys = descriptors
      .filter((d) => d.group === 'gpu-lifecycle')
      .map((d) => d.key)
      .sort();
    const registryKeys = knobsInGroup('gpu-lifecycle')
      .map((k) => k.key)
      .sort();
    expect(mockKeys).toEqual(registryKeys);
    // The retired knobs must be gone from the mock specifically.
    for (const dead of ['gpu.concurrency', 'gpu.vramBudget', 'gpu.safeCoexistMb']) {
      expect(mockKeys).not.toContain(dead);
    }
    expect(mockKeys).toContain('gpu.reserveMb');
  });

  /* #1786: the §12 dialogue-structure attribution group was absent from the
     mock entirely, so it could not be screenshotted for the wiki. Same
     mirror-the-registry-exactly guard as gpu-lifecycle above. */
  it('analyzer-structure descriptor keys mirror the registry group', async () => {
    const { descriptors } = await mockGetConfig();
    const mockKeys = descriptors
      .filter((d) => d.group === 'analyzer-structure')
      .map((d) => d.key)
      .sort();
    const registryKeys = knobsInGroup('analyzer-structure')
      .map((k) => k.key)
      .sort();
    expect(mockKeys).toEqual(registryKeys);
    expect(mockKeys.length).toBeGreaterThan(0);
  });

  /* #2259 — the mock catalogue is now PROJECTED from the registry (see
     api.ts's MOCK_CONFIG_DESCRIPTORS = allKnobDescriptors()), so a
     per-field parity check against KNOBS on the shared key set is
     tautological — both sides are the same projection of the same data by
     construction. What this guards instead is the mock's *construction*:
     (1) a registry knob silently dropped by a `.filter`/`.slice` in api.ts
     (the #2259 gap-1 failure mode), (2) a descriptor's `group` not
     resolving to any group the mock returns (the failure mode the
     group-list rewrite below introduces), and (3) a reversion to a
     hand-copied descriptor list that duplicates a registry key — the exact
     `tts.qwen.device` shape #2259 removed, plus the non-vacuity floor so an
     accidentally-empty KNOBS/descriptors projection can't pass this whole
     block by asserting nothing. */
  it('every registry knob has a mock descriptor', async () => {
    const { descriptors } = await mockGetConfig();
    const mockKeys = new Set(descriptors.map((d) => d.key));
    for (const k of KNOBS) {
      expect(mockKeys.has(k.key)).toBe(true);
    }
    expect(descriptors.length).toBeGreaterThan(100);
    expect(new Set(descriptors.map((d) => d.key)).size).toBe(descriptors.length);
  });

  /* #2270 — the last two UI-only hand-authored descriptors are gone
     (registry⊆mock and key-uniqueness above don't bound the mock's total
     size, so this pins it exactly): the mock catalogue is now the registry
     projection with NO extra keys at all, not "registry plus N declared
     exceptions". A reversion that appends even one hand-authored descriptor
     back onto MOCK_CONFIG_DESCRIPTORS fails this. */
  it('the mock catalogue has no descriptors beyond the registry', async () => {
    const { descriptors } = await mockGetConfig();
    const registryKeys = new Set(KNOBS.map((k) => k.key));
    const mockOnlyKeys = descriptors.filter((d) => !registryKeys.has(d.key)).map((d) => d.key);
    expect(mockOnlyKeys).toEqual([]);
    expect(descriptors.length).toBe(KNOBS.length);
  });

  it("every mock descriptor's group resolves to a group mockGetConfig() returns", async () => {
    const { descriptors, groups } = await mockGetConfig();
    const groupIds = new Set(groups.map((g) => g.id));
    for (const d of descriptors) {
      expect(groupIds.has(d.group)).toBe(true);
    }
  });
});

describe('mockGetConfig seed (#3084 e2e)', () => {
  it('merges __SEED_CONFIG_VALUES__ over the mock values', async () => {
    (globalThis as Record<string, unknown>).__SEED_CONFIG_VALUES__ = {
      'tts.kokoro.device': { key: 'tts.kokoro.device', effective: 'cuda:0', source: 'override', locked: false, overridden: true },
    };
    try {
      const res = await mockGetConfig();
      expect(res.values['tts.kokoro.device']?.effective).toBe('cuda:0');
    } finally {
      delete (globalThis as Record<string, unknown>).__SEED_CONFIG_VALUES__;
    }
  });
});

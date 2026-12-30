/* Mock-side tests for the voice-library api surface (fs-38 Wave 1, Task 12,
   GET/PATCH/DELETE /api/voice-library and friends). Imports the mock pair
   directly because the api module locks USE_MOCKS at import time — mirrors
   api.mock-state.test.ts's pattern (flipping the env in a test file is too
   late to swap api.* over to the mock branch). */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  api,
  mockListVoiceLibrary,
  mockDesignLibraryVoice,
  mockDeleteVoiceLibrary,
  mockPromoteLibraryRedesign,
  mockAssignLibraryVoice,
  mockRevokeVoiceLibraryEntry,
  mockCloneVoice,
  mockPatchVoiceLibrary,
  mockRetryCloneEngine,
  _mockAssignGuardError,
  _mockAssignAdvisory,
  _mockAssignWrittenSlots,
  _resetMockVoiceLibrary,
} from './api';
import { MOCK_VOICE_LIBRARY_ENTRIES, type VoiceLibraryEntry } from '../mocks/voice-library';

beforeEach(() => {
  _resetMockVoiceLibrary();
});

describe('mock voice library', () => {
  it('list returns the seeded fixtures', async () => {
    const { voices } = await mockListVoiceLibrary();
    expect(voices).toHaveLength(MOCK_VOICE_LIBRARY_ENTRIES.length);
    expect(voices.map((v) => v.voiceUuid).sort()).toEqual(
      MOCK_VOICE_LIBRARY_ENTRIES.map((v) => v.voiceUuid).sort(),
    );
  });

  it('design appends a new entry to the list', async () => {
    const before = await mockListVoiceLibrary();

    const { entry, previewUrl } = await mockDesignLibraryVoice({
      name: 'New Voice',
      persona: 'A cheerful narrator.',
    });
    expect(entry.name).toBe('New Voice');
    expect(entry.provenance).toBe('designed');
    expect(previewUrl).toBeTruthy();

    const after = await mockListVoiceLibrary();
    expect(after.voices).toHaveLength(before.voices.length + 1);
    expect(after.voices.some((v) => v.voiceUuid === entry.voiceUuid)).toBe(true);
  });

  it('delete without confirm on the in-use fixture returns the 409-shaped usage payload', async () => {
    const result = await mockDeleteVoiceLibrary('lib-used');

    expect('usage' in result).toBe(true);
    if ('usage' in result) {
      expect(result.usage.length).toBeGreaterThan(0);
      expect(result.usage[0]).toMatchObject({
        bookId: expect.any(String),
        characterId: expect.any(String),
      });
    }

    // Refused delete leaves the entry in place.
    const { voices } = await mockListVoiceLibrary();
    expect(voices.some((v) => v.voiceUuid === 'lib-used')).toBe(true);
  });

  it('delete with confirm on the in-use fixture succeeds for the listed usage and removes the entry', async () => {
    const asked = await mockDeleteVoiceLibrary('lib-used');
    const usageDigest = 'usageDigest' in asked ? asked.usageDigest : '';
    expect(await mockDeleteVoiceLibrary('lib-used', { confirm: true })).toEqual(asked);
    const result = await mockDeleteVoiceLibrary('lib-used', { confirm: true, usageDigest });
    expect(result).toEqual({ deleted: true });

    const { voices } = await mockListVoiceLibrary();
    expect(voices.some((v) => v.voiceUuid === 'lib-used')).toBe(false);
  });

  it('promote-redesign persists the edited persona onto the entry', async () => {
    const before = await mockListVoiceLibrary();
    const original = before.voices.find((v) => v.voiceUuid === 'lib-pinned');
    expect(original?.persona).toBe(
      'A weathered ship captain, baritone, northern English, authoritative.',
    );

    const updated = await mockPromoteLibraryRedesign('lib-pinned', {
      persona: 'A jovial retired quartermaster, tenor, softer edge.',
    });
    expect(updated.persona).toBe('A jovial retired quartermaster, tenor, softer edge.');

    const after = await mockListVoiceLibrary();
    const persisted = after.voices.find((v) => v.voiceUuid === 'lib-pinned');
    expect(persisted?.persona).toBe('A jovial retired quartermaster, tenor, softer edge.');
  });

  it('#1808 — revoke on an unknown voiceUuid throws a clear error instead of crashing on find()!', async () => {
    await expect(mockRevokeVoiceLibraryEntry('nope')).rejects.toThrow(/no voice-library entry/i);
  });
});

/* fs-38 Wave 3c, Task 29 [ADV-C4][AC-I10][EX-15] — the assign mock used to
   return `{ updated: 1 }` unconditionally, with none of the real route's
   three 409s. `_mockAssignGuardError` is unit-tested directly against
   ad-hoc entries (rather than growing MOCK_VOICE_LIBRARY_ENTRIES, which the
   e2e voice-library spec's card-count assertions count) for the guard
   logic itself, and `mockAssignLibraryVoice` is exercised end-to-end
   against the real `lib-cloned-demo`/`lib-cloned-revoked` fixtures for the
   success + fixture-shape cases. */
describe('mock assign guards (fs-38 Wave 3c, Task 29)', () => {
  const baseConsent = {
    personName: 'Mum',
    relationship: 'family-with-permission' as const,
    permittedUse: 'personal' as const,
    attestedAt: '2026-07-20T00:00:00Z',
    attestedBy: 'me',
  };

  function makeCloned(overrides: Partial<VoiceLibraryEntry> = {}): VoiceLibraryEntry {
    return {
      voiceUuid: 'lib-clone-test',
      name: 'Test clone',
      provenance: 'cloned',
      tags: [],
      pinned: false,
      consent: baseConsent,
      engines: { qwen: { status: 'ready', baseModel: 'qwen3-tts-0.6b-2026-05' } },
      createdAt: '2026-07-20T00:00:00Z',
      updatedAt: '2026-07-20T00:00:00Z',
      ...overrides,
    };
  }

  it('409s a revoked entry', () => {
    const entry = makeCloned({ consent: { ...baseConsent, revokedAt: '2026-07-22T00:00:00Z' } });
    expect(_mockAssignGuardError(entry, undefined)).toBe(
      'Consent for this voice has been revoked.',
    );
  });

  it('409s a cloned entry with no engines[] and no retained reference clip (#1933 — replaces the retired Qwen-only "not ready" gate)', () => {
    const entry = makeCloned({ engines: {} });
    expect(_mockAssignGuardError(entry, undefined)).toBe(
      '"Test clone" has no retained reference clip and its Qwen voice is not ready, so there is nothing to derive it from. Re-clone the voice before assigning it to this character.',
    );
  });

  it('409s a ready, non-revoked cloned entry assigned to a non-clone-capable engine', () => {
    const entry = makeCloned();
    expect(_mockAssignGuardError(entry, 'kokoro-v1')).toMatch(/Cloned voices render on Qwen/);
  });

  it('allows a ready, non-revoked cloned entry assigned to Qwen', () => {
    const entry = makeCloned();
    expect(_mockAssignGuardError(entry, 'qwen3-tts-0.6b')).toBeNull();
  });

  it('allows a designed (non-cloned) entry regardless of modelKey — the guards are cloned-only, matching the real route', () => {
    const entry = makeCloned({ provenance: 'designed' });
    expect(_mockAssignGuardError(entry, 'kokoro-v1')).toBeNull();
  });

  it('checks revoked consent before readiness — guard order matches the real route', () => {
    const entry = makeCloned({
      engines: {},
      consent: { ...baseConsent, revokedAt: '2026-07-22T00:00:00Z' },
    });
    expect(_mockAssignGuardError(entry, undefined)).toBe(
      'Consent for this voice has been revoked.',
    );
  });

  /* #1933 — mock mirrors of three representative shapes from the server
     suite's T1/T3/T6b (server/src/routes/voice-library.test.ts): a
     coqui-routed assign despite a failed qwen slot (200 + advisory), a
     coqui-routed assign of a failed xtts slot even though qwen is ready
     (409 naming Coqui), and a coqui-routed assign of a transcript-less
     clip (200 + Qwen-transcript advisory). Tested directly against the
     exported guard/advisory helpers rather than growing
     `MOCK_VOICE_LIBRARY_ENTRIES` (same rationale as the guard tests
     above) — mock mode has no filesystem, so `master` presence alone
     stands in for the server's clip-on-disk check (see
     `_mockClonedAssignBlock`'s own doc comment). */
  describe('per-engine readiness gate (#1933)', () => {
    it('T1-mirror — allows a coqui-routed assign despite a terminally failed qwen slot, with a Qwen advisory', () => {
      const entry = makeCloned({
        engines: { qwen: { status: 'failed' } },
        master: {
          clipFile: 'master.wav',
          sampleRate: 24_000,
          durationSeconds: 5,
          transcript: 'hello there',
          transcriptSource: 'whisper',
          captureMethod: 'record',
        },
      });
      expect(_mockAssignGuardError(entry, 'coqui-xtts-v2')).toBeNull();
      const advisory = _mockAssignAdvisory(entry, 'coqui-xtts-v2');
      expect(advisory).toMatch(/Qwen/);
      expect(advisory).toMatch(/failed to derive/);
    });

    /* T2-mirror — the mock had NO test at all exercising `_mockBlockMessage`'s
       `'failed'` arm for a QWEN-routed assign (every prior mock test with a
       failed qwen slot only ever reached it via the ADVISORY path, routed
       to coqui). Confirmed by mutation: hardcoding this arm's routed AND
       alternative-engine labels to fixed (wrong) values left all prior
       mock tests green. */
    it('T2-mirror — 409s a qwen-routed assign of the same terminally failed qwen slot', () => {
      const entry = makeCloned({ engines: { qwen: { status: 'failed' } } });
      const error = _mockAssignGuardError(entry, 'qwen3-tts-0.6b');
      /* Anchored to surrounding prose, not bare engine names — see the
         server T2/T3's equivalent comment: presence-only substring checks
         survive a label MISPLACEMENT (the first `${label}` swapped for
         the other engine's), which still leaves both names present
         somewhere in the string, just bound to the wrong clause. */
      expect(error).toMatch(/Qwen voice failed to derive/);
      expect(error).toMatch(/cast this character on Coqui XTTS v2 instead/);
    });

    it('T3-mirror — 409s a coqui-routed assign of a failed xtts slot even though qwen is ready', () => {
      const entry = makeCloned({
        engines: { qwen: { status: 'ready', baseModel: 'x' }, xtts: { status: 'failed' } },
      });
      const error = _mockAssignGuardError(entry, 'coqui-xtts-v2');
      // Anchored to surrounding prose — see T2-mirror's comment.
      expect(error).toMatch(/Coqui XTTS v2 voice failed to derive/);
      expect(error).toMatch(/cast this character on Qwen instead/);
    });

    it('T6b-mirror — allows a coqui-routed assign of a transcript-less clip, with a Qwen transcript advisory', () => {
      const entry = makeCloned({
        engines: {},
        master: {
          clipFile: 'master.wav',
          sampleRate: 24_000,
          durationSeconds: 5,
          transcript: '',
          transcriptSource: 'whisper',
          captureMethod: 'record',
        },
      });
      expect(_mockAssignGuardError(entry, 'coqui-xtts-v2')).toBeNull();
      const advisory = _mockAssignAdvisory(entry, 'coqui-xtts-v2');
      expect(advisory).toMatch(/Qwen/);
      expect(advisory).toMatch(/transcript/);
    });

    /* T9-mirror — closes a hole T1/T3/T6b-mirror leave open: none of them
       have a COQUI slot that is itself `ready`, so an implementation that
       narrowed case 2 ("a ready slot is always OK") to `engine === 'qwen'`
       would pass all three above while silently over-blocking every
       coqui-ready case. This is the coqui-routed mirror of the "allows a
       ready, non-revoked cloned entry assigned to Qwen" case above. */
    it('T9-mirror — allows a coqui-routed assign whose OWN (xtts) slot is ready, even with no master and an irrelevantly-failed qwen slot', () => {
      const entry = makeCloned({
        engines: { qwen: { status: 'failed' }, xtts: { status: 'ready', coquiVersion: 'x' } },
      });
      expect(_mockAssignGuardError(entry, 'coqui-xtts-v2')).toBeNull();
      const advisory = _mockAssignAdvisory(entry, 'coqui-xtts-v2');
      expect(advisory).toMatch(/Qwen/);
    });

    /* T11-mirror — closes a hole in the OTHER arm: a mirror that scoped
       the "no master / clip gone" check to `engine === 'qwen'` (mirroring
       the transcript clause's own qwen-only scoping one line down) would
       let a master-less cloned entry through on a COQUI-routed character.
       Neither the "no engines[]" guard test above nor T1/T3/T6b/T9-mirror
       covers this — all of them either route to Qwen or have a master. */
    it('T11-mirror — 409s a coqui-routed assign of a cloned entry with no master at all', () => {
      const entry = makeCloned({ engines: {} });
      expect(_mockAssignGuardError(entry, 'coqui-xtts-v2')).toMatch(/no retained reference clip/);
      expect(_mockAssignGuardError(entry, 'coqui-xtts-v2')).toMatch(/Coqui XTTS v2/);
    });

    /* T12-mirror — pins `_mockAdvisoryMessage`'s `'no-clip'` arm, which none
       of T1/T3/T6b/T9/T11-mirror reach: T9-mirror (the other case with an
       irrelevant qwen problem) sets `qwen: { status: 'failed' }`, so its
       OTHER-engine evaluation takes the `'failed'` arm, not `'no-clip'`.
       Here the routed (qwen, default via `makeCloned`) slot is healthy —
       the assign succeeds — and the OTHER (coqui) slot is simply absent
       with no master to derive from, so the advisory must name the
       'no-clip' reason specifically. */
    it('T12-mirror — pins the no-clip advisory string when a qwen-routed assign\'s OTHER (coqui) slot has no master to derive from', () => {
      const entry = makeCloned(); // default engines: { qwen: { status: 'ready', ... } }, no master, no xtts
      expect(_mockAssignGuardError(entry, 'qwen3-tts-0.6b')).toBeNull();
      const advisory = _mockAssignAdvisory(entry, 'qwen3-tts-0.6b');
      expect(advisory).toMatch(/Coqui XTTS v2/);
      expect(advisory).toMatch(/has no retained reference clip/);
      expect(advisory).toMatch(/can never be derived/);
    });

    /* T13-mirror — pins `_mockAdvisoryMessage`'s `'failed'` arm for the
       OTHER-COQUI case, the mirror image of T1-mirror/T9-mirror (both of
       which only ever exercise this arm with the OTHER engine being
       Qwen). A `${label}` substitution hardcoded to "Qwen" in this arm
       would pass every prior mock test undetected. */
    it('T13-mirror — pins the failed advisory string naming Coqui when a qwen-routed assign\'s OTHER (coqui) slot is terminally failed', () => {
      const entry = makeCloned({
        engines: { qwen: { status: 'ready', baseModel: 'x' }, xtts: { status: 'failed' } },
      });
      expect(_mockAssignGuardError(entry, 'qwen3-tts-0.6b')).toBeNull();
      const advisory = _mockAssignAdvisory(entry, 'qwen3-tts-0.6b');
      expect(advisory).toMatch(/Coqui XTTS v2/);
      expect(advisory).toMatch(/failed to derive/);
    });

    /* T14-mirror — pins `_mockAdvisoryMessage`'s `'no-clip'` arm for the
       OTHER-QWEN case, the mirror image of T12-mirror (which only ever
       exercises this arm with the OTHER engine being Coqui). A `${label}`
       substitution hardcoded to "Coqui XTTS v2" in this arm would pass
       T12-mirror undetected. */
    it('T14-mirror — pins the no-clip advisory string naming Qwen when a coqui-routed assign\'s OTHER (qwen) slot has no master to derive from', () => {
      const entry = makeCloned({
        engines: { xtts: { status: 'ready', coquiVersion: 'x' } },
      });
      expect(_mockAssignGuardError(entry, 'coqui-xtts-v2')).toBeNull();
      const advisory = _mockAssignAdvisory(entry, 'coqui-xtts-v2');
      expect(advisory).toMatch(/Qwen/);
      expect(advisory).toMatch(/has no retained reference clip/);
      expect(advisory).toMatch(/can never be derived/);
    });
  });

  it('mockAssignLibraryVoice succeeds for the ready lib-cloned-demo fixture', async () => {
    const result = await mockAssignLibraryVoice('lib-cloned-demo', {
      bookId: 'b1',
      characterId: 'c1',
      modelKey: 'qwen3-tts-0.6b',
    });
    /* `lib-cloned-demo` is CLONED, so both clone-capable slots are written. */
    expect(result).toEqual({ updated: 1, written: ['qwen', 'coqui'] });
  });

  /* fs-38 Wave 3c, Task 41 — this test used to pin the OLD "deliberate lag"
     contract on purpose: `mockAssignLibraryVoice` mirrored the assign route
     as it stood before Task 24, which still hardcoded the qwen slot, so a
     coqui-routed assign 409'd here even though `lib-cloned-demo` carries a
     ready `xtts` slot too. Task 24 landed on this branch and made the real
     route engine-aware (coqui joined `CLONE_CAPABLE_ENGINES`), so the mock
     guard (`_mockAssignGuardError`, api.ts) was re-mirrored to match — this
     now asserts the NEW contract: a cloned voice with a ready xtts slot
     assigns cleanly on a coqui-routed character, same as it always did on
     qwen. Kept as a test, not deleted, so the old defect can't quietly come
     back the next time the route or the mock changes independently. */
  it('mockAssignLibraryVoice succeeds for lib-cloned-demo on a coqui assign — its xtts slot is ready', async () => {
    const result = await mockAssignLibraryVoice('lib-cloned-demo', {
      bookId: 'b1',
      characterId: 'c1',
      modelKey: 'coqui-xtts-v2',
    });
    expect(result).toEqual({ updated: 1, written: ['qwen', 'coqui'] });
  });

  it('mockAssignLibraryVoice 409s the real lib-cloned-revoked fixture', async () => {
    await expect(
      mockAssignLibraryVoice('lib-cloned-revoked', { bookId: 'b1', characterId: 'c1' }),
    ).rejects.toThrow('Consent for this voice has been revoked.');
  });

  /* GATE 1 [F1] — the mock's mirror of the route's `shouldWriteCoquiSlot`.
     The point of mirroring it at all is that mock mode must be able to
     produce the DECLINED-coqui response, or no mock-mode surface (including
     the e2e spec) can exercise the reconciliation the finding is about. */
  describe('_mockAssignWrittenSlots — which slots the mock reports written', () => {
    it('reports both slots for a cloned entry (always clone-capable on both)', () => {
      expect(_mockAssignWrittenSlots(makeCloned())).toEqual(['qwen', 'coqui']);
    });

    it('reports qwen ONLY for a designed entry with no coqui artifact', () => {
      expect(
        _mockAssignWrittenSlots(
          makeCloned({ provenance: 'designed', engines: { qwen: { status: 'ready' } } }),
        ),
      ).toEqual(['qwen']);
    });

    it('reports both slots for a designed entry that already carries an xtts artifact', () => {
      expect(
        _mockAssignWrittenSlots(
          makeCloned({
            provenance: 'designed',
            engines: { qwen: { status: 'ready' }, xtts: { status: 'ready' } },
          }),
        ),
      ).toEqual(['qwen', 'coqui']);
    });

    it('reports qwen ONLY for an imported entry, even with an xtts artifact present', () => {
      /* Discriminating against the proxy: `imported` never qualifies on the
         real route regardless of what it has derived, so the xtts check must
         not be reached for it. */
      expect(
        _mockAssignWrittenSlots(
          makeCloned({
            provenance: 'imported',
            consent: undefined,
            engines: { qwen: { status: 'ready' }, xtts: { status: 'ready' } },
          }),
        ),
      ).toEqual(['qwen']);
    });

    it('every designed fixture in MOCK_VOICE_LIBRARY_ENTRIES is qwen-only, so mock mode can reach the declined-coqui path', () => {
      const designed = MOCK_VOICE_LIBRARY_ENTRIES.filter((e) => e.provenance === 'designed');
      expect(designed.length).toBeGreaterThan(0);
      for (const entry of designed) {
        expect(_mockAssignWrittenSlots(entry)).toEqual(['qwen']);
      }
    });
  });

  /* #1943 — the mock must mirror the real route's attester handling. It used
     to hardcode `attestedBy: personName`, so mock mode (every `npm run dev`
     and every e2e run) kept reproducing the exact bug the real path fixed:
     a guardian-of-minor record claiming the child attested for themselves. */
  describe('clone consent attester', () => {
    const consent = {
      personName: 'Ana',
      relationship: 'guardian-of-minor' as const,
      permittedUse: 'personal' as const,
    };

    it('persists a supplied attestedBy distinct from personName', async () => {
      const entry = await mockCloneVoice({
        candidateId: 'cand-1',
        consent: { ...consent, attestedBy: 'Dana' },
      });
      expect(entry.consent?.personName).toBe('Ana');
      expect(entry.consent?.attestedBy).toBe('Dana');
    });

    it('trims a supplied attestedBy', async () => {
      const entry = await mockCloneVoice({
        candidateId: 'cand-1',
        consent: { ...consent, attestedBy: '  Dana  ' },
      });
      expect(entry.consent?.attestedBy).toBe('Dana');
    });

    /* #1959 — non-self relationships require attestedBy; only 'self' can fall
       back to personName. This test (previously testing the fallback on
       guardian-of-minor) is superseded by the clone-voice.test.ts suite. */
    it('requires attestedBy for guardian-of-minor (omitted is rejected)', async () => {
      await expect(
        mockCloneVoice({ candidateId: 'cand-1', consent }),
      ).rejects.toThrow(/attestedBy/);
    });

    it('requires attestedBy for guardian-of-minor (blank is rejected)', async () => {
      await expect(
        mockCloneVoice({
          candidateId: 'cand-1',
          consent: { ...consent, attestedBy: '   ' },
        }),
      ).rejects.toThrow(/attestedBy/);
    });
  });

  /* #1974 — the mock's structural consent validation must mirror the real
     route's validateConsentDraft before the attestedBy gate, returning 422
     (not raw TypeError or 400) for malformed drafts. */
  describe('clone consent structural validation (422)', () => {
    it('rejects when consent is absent → 422', async () => {
      await expect(
        mockCloneVoice({
          candidateId: 'cand-1',
          consent: undefined as any,
        }),
      ).rejects.toThrow(/A complete consent record/);
      await expect(
        mockCloneVoice({
          candidateId: 'cand-1',
          consent: undefined as any,
        }),
      ).rejects.toThrow(/A complete consent record/);
    });

    it('rejects when relationship is absent → 422 (not 400)', async () => {
      await expect(
        mockCloneVoice({
          candidateId: 'cand-1',
          consent: {
            personName: 'Alice',
            permittedUse: 'personal',
          } as any,
        }),
      ).rejects.toThrow(/A complete consent record/);
      await expect(
        mockCloneVoice({
          candidateId: 'cand-1',
          consent: {
            personName: 'Alice',
            permittedUse: 'personal',
          } as any,
        }),
      ).rejects.not.toThrow(/attestedBy/);
    });

    it('rejects when personName is empty → 422', async () => {
      await expect(
        mockCloneVoice({
          candidateId: 'cand-1',
          consent: {
            personName: '   ',
            relationship: 'self',
            permittedUse: 'personal',
          },
        }),
      ).rejects.toThrow(/A complete consent record/);
      await expect(
        mockCloneVoice({
          candidateId: 'cand-1',
          consent: {
            personName: '   ',
            relationship: 'self',
            permittedUse: 'personal',
          },
        }),
      ).rejects.toThrow(/A complete consent record/);
    });

    it('rejects when permittedUse is not "personal" → 422', async () => {
      await expect(
        mockCloneVoice({
          candidateId: 'cand-1',
          consent: {
            personName: 'Alice',
            relationship: 'self',
            permittedUse: 'commercial' as any,
          },
        }),
      ).rejects.toThrow(/A complete consent record/);
    });

    it('accepts valid self consent without attestedBy', async () => {
      const entry = await mockCloneVoice({
        candidateId: 'cand-1',
        consent: {
          personName: 'Alice',
          relationship: 'self',
          permittedUse: 'personal',
        },
      });
      expect(entry.consent?.personName).toBe('Alice');
      expect(entry.consent?.attestedBy).toBe('Alice'); // falls back to personName
    });

    it('accepts valid non-self consent with attestedBy', async () => {
      const entry = await mockCloneVoice({
        candidateId: 'cand-1',
        consent: {
          personName: 'Ana',
          relationship: 'guardian-of-minor',
          permittedUse: 'personal',
          attestedBy: 'Dana',
        },
      });
      expect(entry.consent?.personName).toBe('Ana');
      expect(entry.consent?.attestedBy).toBe('Dana');
    });
  });
});

/* Plan 276 (fs-cast-readiness), Decisions 6/7 — mock mirrors of the transcript
   PATCH and the engine-retry route, added by ed40432a with no paired tests
   (the gap this describe closes). Cases below are DERIVED from the
   server-side ones in server/src/routes/voice-library.test.ts's
   `describe('transcript edit (plan 276, Decision 6)')` and
   `describe('POST /api/voice-library/:voiceUuid/engines/:engine/retry (plan
   276, Decision 7)')`, so the two sides are provably mirrored.

   None of MOCK_VOICE_LIBRARY_ENTRIES carries a `failed` engine slot — mock
   mode never fails a clone derive (mockCloneVoice always seeds `qwen: {
   status: 'ready' }`) — so the failed-slot fixtures below clone a fresh
   entry via mockCloneVoice and then mutate the SAME object mockCloneVoice
   already pushed into the module's private entries array (JS objects are
   by-reference, and mockCloneVoice returns the exact instance it stored).
   This is the only way to reach that state without adding a new canned
   fixture — which would perturb e2e/voice-library.spec.ts's hardcoded
   voice-library-card counts (6/7/8/9), well outside this task's scope. */
describe('mock PATCH transcript + retry (plan 276, Decisions 6/7)', () => {
  async function makeClone(): Promise<VoiceLibraryEntry> {
    return mockCloneVoice({
      candidateId: 'cand-1',
      consent: {
        personName: 'Dad',
        relationship: 'family-with-permission',
        permittedUse: 'personal',
        attestedBy: 'me',
      },
    });
    // engines: { qwen: { status: 'ready', baseModel: 'qwen3-tts-0.6b-2026-05' } }
    // master.transcript: the canned Whisper text, transcriptSource: 'whisper'
  }

  describe('transcript edit', () => {
    it('persists master.transcript with transcriptSource "user" (mirrors the server route)', async () => {
      const entry = await makeClone();

      const updated = await mockPatchVoiceLibrary(entry.voiceUuid, {
        transcript: 'the corrected transcript',
      });

      expect(updated.master?.transcript).toBe('the corrected transcript');
      expect(updated.master?.transcriptSource).toBe('user');
    });

    it('updates `sampleTranscript` in the SAME write as the transcript edit — the second persisted copy the naive `...patch` spread would have missed', async () => {
      const entry = await makeClone();

      const updated = await mockPatchVoiceLibrary(entry.voiceUuid, {
        transcript: 'the corrected transcript',
      });

      expect(updated.sampleTranscript).toBe('the corrected transcript');
    });

    it('clears both language stamps (entry.languageCode and master.languageCode) rather than leaving them contradicting the new text', async () => {
      const entry = await makeClone();
      entry.languageCode = 'en';
      entry.master = { ...entry.master!, languageCode: 'en' };

      const updated = await mockPatchVoiceLibrary(entry.voiceUuid, {
        transcript: 'un texte corrigé en français',
      });

      expect(updated.languageCode).toBeUndefined();
      expect(updated.master?.languageCode).toBeUndefined();
    });

    it('clears a `failed` qwen slot when the new transcript is non-empty', async () => {
      const entry = await makeClone();
      entry.engines = { qwen: { status: 'failed', baseModel: 'old' } };

      const updated = await mockPatchVoiceLibrary(entry.voiceUuid, {
        transcript: 'the fix that unblocks a derive',
      });

      expect(updated.engines.qwen).toBeUndefined();
    });

    it('does NOT clear a `failed` qwen slot when the new transcript is blank', async () => {
      const entry = await makeClone();
      entry.engines = { qwen: { status: 'failed', baseModel: 'old' } };

      const updated = await mockPatchVoiceLibrary(entry.voiceUuid, { transcript: '' });

      expect(updated.engines.qwen).toEqual({ status: 'failed', baseModel: 'old' });
    });

    it('leaves a HEALTHY (non-failed) qwen slot untouched by a transcript edit', async () => {
      const entry = await makeClone(); // engines.qwen.status === 'ready'

      const updated = await mockPatchVoiceLibrary(entry.voiceUuid, {
        transcript: 'a corrected transcript',
      });

      expect(updated.engines.qwen).toEqual(entry.engines.qwen);
    });
  });

  describe('retry engine', () => {
    it('deletes the slot key for a `failed` qwen slot', async () => {
      const entry = await makeClone();
      entry.engines = { qwen: { status: 'failed', baseModel: 'old' } };

      const updated = await mockRetryCloneEngine(entry.voiceUuid, 'qwen');

      expect(updated.engines.qwen).toBeUndefined();
      expect('qwen' in updated.engines).toBe(false);
    });

    it('is a no-op on a `ready` slot', async () => {
      const entry = await makeClone(); // engines.qwen.status === 'ready'

      const updated = await mockRetryCloneEngine(entry.voiceUuid, 'qwen');

      expect(updated.engines.qwen).toEqual(entry.engines.qwen);
    });

    it('is a no-op on an absent slot', async () => {
      const entry = await makeClone(); // no xtts key at all

      const updated = await mockRetryCloneEngine(entry.voiceUuid, 'coqui');

      expect(updated.engines.xtts).toBeUndefined();
    });

    /* Invariant 2 (plan 276) — library slots are keyed `qwen`/`xtts`, but the
       ENGINE name for Coqui is `coqui`. `mockRetryCloneEngine` must map via
       `manifestSlotFor`, never a hardcoded ternary (the shape this commit
       replaces) or a raw `entry.engines.coqui` index (which doesn't exist on
       the type at all). Reached via the engine name, not the slot key, so a
       wrong-slot mapping bug is exactly what this catches. */
    it('retry via engine name `coqui` clears the `xtts` slot, leaving the qwen slot untouched', async () => {
      const entry = await makeClone();
      entry.engines = { ...entry.engines, xtts: { status: 'failed', coquiVersion: 'old' } };

      const updated = await mockRetryCloneEngine(entry.voiceUuid, 'coqui');

      expect(updated.engines.xtts).toBeUndefined();
      expect(updated.engines.qwen).toEqual(entry.engines.qwen);
    });
  });
});

describe('mock voice uuid minting - CSPRNG, #2416 step 4', () => {
  it('design mints a full v4 lib- uuid, not the 8-char base36 truncation', async () => {
    const { entry } = await mockDesignLibraryVoice({
      name: 'Uuid Shape',
      persona: 'A narrator.',
    });
    expect(entry.voiceUuid).toMatch(
      /^lib-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });

  it('two consecutive design create calls return distinct voiceUuids', async () => {
    const first = await mockDesignLibraryVoice({ name: 'A', persona: 'p.' });
    const second = await mockDesignLibraryVoice({ name: 'B', persona: 'p.' });
    expect(first.entry.voiceUuid).toMatch(/^lib-/);
    expect(second.entry.voiceUuid).toMatch(/^lib-/);
    expect(first.entry.voiceUuid).not.toBe(second.entry.voiceUuid);
  });

  it('two consecutive clone create calls return distinct lib-clone- voiceUuids', async () => {
    const consent = {
      personName: 'Ana',
      relationship: 'self' as const,
      permittedUse: 'personal' as const,
    };
    const first = await mockCloneVoice({ candidateId: 'cand-a', consent });
    const second = await mockCloneVoice({ candidateId: 'cand-b', consent });
    expect(first.voiceUuid).toMatch(/^lib-clone-/);
    expect(second.voiceUuid).toMatch(/^lib-clone-/);
    expect(first.voiceUuid).not.toBe(second.voiceUuid);
  });
});

/* #5000 — the real calls (VITE_USE_MOCKS is unset under vitest, so api===real),
   fetch stubbed as in api-assign-library-voice.test.ts. A failed sample or clone
   shows the server's sentence, never the raw response body. */
describe('voice sample / clone failures show the server sentence (#5000)', () => {
  const SENTENCE = 'Not enough GPU memory for qwen (3072MB) — free VRAM or attach a second GPU.';
  const stubFailure = (status: number, body: string) =>
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, { status })));
  const messageOf = (call: Promise<unknown>) =>
    call.then(
      () => 'resolved',
      (e: Error) => e.message,
    );

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sample: a 503 `{ error }` body rejects with exactly that sentence', async () => {
    stubFailure(503, JSON.stringify({ error: SENTENCE }));
    const message = await messageOf(api.sampleLibraryVoice('lib-1'));
    expect(message).toBe(SENTENCE);
    expect(message).not.toContain('{');
  });

  it('sample: a 503 `{ code, message, blockers }` body rejects with the message', async () => {
    stubFailure(503, JSON.stringify({ code: 'no_capacity', message: 'X', blockers: [] }));
    expect(await messageOf(api.sampleLibraryVoice('lib-1'))).toBe('X');
  });

  it('sample: a 500 with an empty body rejects with the generic text and status', async () => {
    stubFailure(500, '');
    expect(await messageOf(api.sampleLibraryVoice('lib-1'))).toBe(
      'Voice library sample failed (500).',
    );
  });

  it('sample: a 502 with an HTML body rejects with the generic text, not the HTML', async () => {
    stubFailure(502, '<html><body><h1>502 Bad Gateway</h1></body></html>');
    expect(await messageOf(api.sampleLibraryVoice('lib-1'))).toBe(
      'Voice library sample failed (502).',
    );
  });

  it('sample: a short plain-text body is shown as the sentence', async () => {
    stubFailure(500, '  Sidecar is restarting.\n');
    expect(await messageOf(api.sampleLibraryVoice('lib-1'))).toBe('Sidecar is restarting.');
  });

  it('sample: a long plain-text body falls back to the generic text', async () => {
    stubFailure(500, 'stack frame '.repeat(40));
    expect(await messageOf(api.sampleLibraryVoice('lib-1'))).toBe(
      'Voice library sample failed (500).',
    );
  });

  it('sample: JSON without a sentence falls back to the generic text', async () => {
    stubFailure(500, JSON.stringify({ code: 'boom', error: '' }));
    expect(await messageOf(api.sampleLibraryVoice('lib-1'))).toBe(
      'Voice library sample failed (500).',
    );
  });

  it('clone sample: a JSON `{ error }` body rejects with that sentence', async () => {
    stubFailure(400, JSON.stringify({ error: 'That recording is too short.' }));
    expect(await messageOf(api.cloneVoiceSample(new FormData()))).toBe(
      'That recording is too short.',
    );
  });

  it('voice clone: a JSON `{ error }` body rejects with that sentence', async () => {
    stubFailure(422, JSON.stringify({ error: 'A complete consent record is required.' }));
    const body = {
      candidateId: 'cand-a',
      consent: {
        personName: 'Ana',
        relationship: 'self' as const,
        permittedUse: 'personal' as const,
      },
    };
    expect(await messageOf(api.cloneVoice(body))).toBe('A complete consent record is required.');
  });
  it('logs the raw body when it falls back, so a gateway fault leaves a diagnostic', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      stubFailure(502, '<html><body><h1>502 Bad Gateway</h1></body></html>');
      await messageOf(api.sampleLibraryVoice('lib-1'));
      expect(err).toHaveBeenCalledTimes(1);
      expect(String(err.mock.calls[0][0])).toContain('<h1>502 Bad Gateway</h1>');
      expect(String(err.mock.calls[0][0])).toContain('502');
    } finally {
      err.mockRestore();
    }
  });

  it('does not log when the body already gave a sentence', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      stubFailure(503, JSON.stringify({ error: SENTENCE }));
      await messageOf(api.sampleLibraryVoice('lib-1'));
      expect(err).not.toHaveBeenCalled();
    } finally {
      err.mockRestore();
    }
  });

  it('design: a 503 `{ error }` body rejects with that sentence, not the JSON', async () => {
    stubFailure(503, JSON.stringify({ error: SENTENCE }));
    expect(await messageOf(api.designLibraryVoice({ persona: 'warm' } as never))).toBe(SENTENCE);
  });

  it('redesign: a 503 `{ error }` body rejects with that sentence, not the JSON', async () => {
    stubFailure(503, JSON.stringify({ error: SENTENCE }));
    expect(await messageOf(api.redesignLibraryVoice('lib-1', { persona: 'warm' }))).toBe(SENTENCE);
  });

  it('redesign: an HTML body rejects with the generic text and status', async () => {
    stubFailure(502, '<html>bad gateway</html>');
    expect(await messageOf(api.redesignLibraryVoice('lib-1', { persona: 'warm' }))).toBe(
      'Voice library redesign failed (502).',
    );
  });

  it('engine retry: a 503 `{ error }` body rejects with that sentence, not the JSON', async () => {
    stubFailure(503, JSON.stringify({ error: SENTENCE }));
    expect(await messageOf(api.retryCloneEngine('lib-1', 'qwen'))).toBe(SENTENCE);
  });
});

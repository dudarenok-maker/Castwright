import { describe, it, expect, vi } from 'vitest';
import { decodeSilentMp3Sec } from '../mocks/audio/silent-mp3.test-util';

describe('DEMO_CAPTURE-gated api.ts mocks (#1286 Quality Gate marketing screenshots)', () => {
  it('mockGetChapterAudio: hollow-tide-2 chapter 7 gets the acoustic+ASR segment override, same timings', async () => {
    vi.resetModules();
    vi.stubEnv('VITE_USE_MOCKS', 'true');
    vi.stubEnv('VITE_DEMO_CAPTURE', '1');
    const { api } = await import('./api');

    const audio = await api.getChapterAudio({ bookId: 'hollow-tide-2', chapterId: 7 });
    const suspects = audio.segments!.filter((s) => s.suspect);

    expect(suspects).toHaveLength(2);
    expect(suspects.map((s) => s.characterId)).toEqual(['dockhand-remy', 'narrator']);
    expect(suspects[0].reasons).toEqual([
      'Content drift — heard "the ropes" where the script says "the ledger."',
    ]);
    expect(suspects[1].reasons).toEqual(['Near-silent — dead air detected before this line.']);
    // Timings unchanged from the generic layout (totalSec=600 default duration):
    // third=200, third*2=400, lateStart=488.
    expect(suspects[0].start).toBe(200);
    expect(suspects[0].end).toBe(400);
    expect(suspects[1].start).toBe(488);
    expect(suspects[1].end).toBe(600);
  });

  it('mockGetChapterAudio: every other chapter/book keeps the generic halloran/narrator segments', async () => {
    vi.resetModules();
    vi.stubEnv('VITE_USE_MOCKS', 'true');
    vi.stubEnv('VITE_DEMO_CAPTURE', '1');
    const { api } = await import('./api');

    const otherChapter = await api.getChapterAudio({ bookId: 'hollow-tide-2', chapterId: 4 });
    expect(
      otherChapter.segments!.filter((s) => s.suspect).map((s) => s.characterId),
    ).toEqual(['halloran', 'narrator']);

    const otherBook = await api.getChapterAudio({ bookId: 'coalfall-commission', chapterId: 3 });
    expect(
      otherBook.segments!.filter((s) => s.suspect).map((s) => s.characterId),
    ).toEqual(['halloran', 'narrator']);
  });

  it('mockGetChapterAudio: the override never fires outside DEMO_CAPTURE', async () => {
    vi.resetModules();
    vi.stubEnv('VITE_USE_MOCKS', 'true');
    vi.stubEnv('VITE_DEMO_CAPTURE', '0');
    const { api } = await import('./api');

    const audio = await api.getChapterAudio({ bookId: 'hollow-tide-2', chapterId: 7 });
    expect(
      audio.segments!.filter((s) => s.suspect).map((s) => s.characterId),
    ).toEqual(['halloran', 'narrator']);
  });

  it('mockGetChapterAudio: the override ignores a passed duration:"00:00" (the mini-player Preview bug)', async () => {
    vi.resetModules();
    vi.stubEnv('VITE_USE_MOCKS', 'true');
    vi.stubEnv('VITE_DEMO_CAPTURE', '1');
    const { api } = await import('./api');

    // Mirrors mini-player.tsx:228's call shape for a chapter whose hydrated
    // duration defaulted to '00:00' (Saltgrave's chapters carry no duration
    // field). Without the totalSec-forcing fix this would collapse
    // durationSec to 0 and deriveIssues would find no issues at all.
    const audio = await api.getChapterAudio({
      bookId: 'hollow-tide-2',
      chapterId: 7,
      duration: '00:00',
    });
    expect(audio.durationSec).toBe(600);
    expect(audio.segments!.filter((s) => s.suspect)).toHaveLength(2);
  });

  it('mockGetChapterAudio: serves silent audio at least as long as the last issue seekSec, cached per duration (#5962, #5964)', async () => {
    vi.resetModules();
    vi.stubEnv('VITE_USE_MOCKS', 'true');
    vi.stubEnv('VITE_DEMO_CAPTURE', '1');
    // Capture the Blob each object URL is made from (restored in `finally`).
    const blobs = new Map<string, Blob>();
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockImplementation((b) => {
      const u = `blob:mock/${blobs.size}`;
      blobs.set(u, b as Blob);
      return u;
    });
    try {
      const { api } = await import('./api');

      // The mini-player seeks to the first issue's seekSec (198 s) on load; a 1 s
      // stub can't be seeked that far ("Audio failed to load."). Check the flagged
      // chapter (600 s) and a generic 40-minute one.
      const cases = [
        { args: { bookId: 'hollow-tide-2', chapterId: 7 }, sec: 600 },
        { args: { bookId: 'coalfall-commission', chapterId: 3, duration: '40:00' }, sec: 2400 },
      ];
      for (const { args, sec } of cases) {
        const audio = await api.getChapterAudio(args);
        expect(audio.durationSec).toBe(sec);
        // The `#mock` fragment keeps the mini player's `?v=` cache-bust suffix inert.
        expect(audio.url).toMatch(/^blob:mock\/\d+#mock$/);
        const blob = blobs.get(audio.url!.replace(/#mock$/, ''))!;
        const bytes = new Uint8Array(
          await new Promise<ArrayBuffer>((resolve, reject) => {
            const r = new FileReader();
            r.onload = () => resolve(r.result as ArrayBuffer);
            r.onerror = () => reject(r.error);
            r.readAsArrayBuffer(blob);
          }),
        );
        const decoded = decodeSilentMp3Sec(bytes);
        const lastSeek =
          Math.max(...audio.segments!.filter((s) => s.suspect).map((s) => s.start!)) - 2;
        expect(decoded).toBeGreaterThanOrEqual(sec);
        expect(decoded).toBeGreaterThan(lastSeek);
        // Same duration => same URL, no rebuild.
        expect((await api.getChapterAudio(args)).url).toBe(audio.url);
      }
      expect(blobs.size).toBe(2);
    } finally {
      createObjectURL.mockRestore();
    }
  });

  it('mockPollRevisions: hollow-tide-2 gets HOLLOW_TIDE_DRIFT_EVENTS and pending: [] under DEMO_CAPTURE', async () => {
    vi.resetModules();
    vi.stubEnv('VITE_USE_MOCKS', 'true');
    vi.stubEnv('VITE_DEMO_CAPTURE', '1');
    const { api } = await import('./api');

    const res = await api.pollRevisions({ bookId: 'hollow-tide-2' });
    expect(res.pending).toEqual([]);
    // Exact-equality is safe here: VOICE_DRIFT_EVENTS (src/data/drift.ts) only
    // seeds bookId 'sb' (x6) and 'cc' (x1) — confirmed zero 'hollow-tide-2'
    // events during plan review — so the merged array is exactly these two.
    expect(res.drift!.map((d) => d.id)).toEqual([
      'drift:hollow-tide-2:2:insp-cray:register',
      'drift:hollow-tide-2:5:dr-wren:warmth',
    ]);
  });

  it('mockPollRevisions/pollRevisionsBulk: pending stays [] for every book id under DEMO_CAPTURE (round-2 fix — not just Hollow Tide)', async () => {
    vi.resetModules();
    vi.stubEnv('VITE_USE_MOCKS', 'true');
    vi.stubEnv('VITE_DEMO_CAPTURE', '1');
    const { api } = await import('./api');

    const coalfall = await api.pollRevisions({ bookId: 'coalfall-commission' });
    expect(coalfall.pending).toEqual([]);

    const bulk = await api.pollRevisionsBulk({ bookIds: ['hollow-tide-1', 'coalfall-commission'] });
    expect(bulk.byBookId['hollow-tide-1'].pending).toEqual([]);
    expect(bulk.byBookId['coalfall-commission'].pending).toEqual([]);
  });

  it('non-demo-capture mode is unaffected: dev pending/drift fixtures still serve for sb/cc', async () => {
    vi.resetModules();
    vi.stubEnv('VITE_USE_MOCKS', 'true');
    vi.stubEnv('VITE_DEMO_CAPTURE', '0');
    const { api } = await import('./api');

    const res = await api.pollRevisions({ bookId: 'sb' });
    expect(res.pending!.length).toBeGreaterThan(0);
    expect(res.drift!.some((d) => d.bookId === 'sb')).toBe(true);
  });

  it('mockGetQaReport: hollow-tide-2 gets a realistic mixed report under DEMO_CAPTURE', async () => {
    vi.resetModules();
    vi.stubEnv('VITE_USE_MOCKS', 'true');
    vi.stubEnv('VITE_DEMO_CAPTURE', '1');
    const { api } = await import('./api');

    const report = await api.getQaReport('hollow-tide-2');
    expect(report.bookId).toBe('hollow-tide-2');
    expect(report.acoustic.linesRerecorded).toBeGreaterThan(0);
    expect(report.asr.linesFlaggedDrift).toBeGreaterThan(0);
    expect(report.configDrift.counts.severe).toBe(1);
    expect(report.configDrift.counts.moderate).toBe(1);
    expect(report.configDrift.events.map((e) => e.characterId)).toEqual(['insp-cray', 'dr-wren']);
    expect(report.voiceDrift.mismatches.length).toBeGreaterThan(0);
  });

  it('mockGetQaReport: every other book keeps the all-clean MOCK_QA_REPORT under DEMO_CAPTURE', async () => {
    vi.resetModules();
    vi.stubEnv('VITE_USE_MOCKS', 'true');
    vi.stubEnv('VITE_DEMO_CAPTURE', '1');
    const { api } = await import('./api');

    const report = await api.getQaReport('hollow-tide-1');
    expect(report.configDrift.counts).toEqual({ mild: 0, moderate: 0, severe: 0 });
    expect(report.acoustic.linesRerecorded).toBe(0);
  });

  it('mockGetQaReport: the override never fires outside DEMO_CAPTURE', async () => {
    vi.resetModules();
    vi.stubEnv('VITE_USE_MOCKS', 'true');
    vi.stubEnv('VITE_DEMO_CAPTURE', '0');
    const { api } = await import('./api');

    const report = await api.getQaReport('hollow-tide-2');
    expect(report.configDrift.counts).toEqual({ mild: 0, moderate: 0, severe: 0 });
    expect(report.acoustic.linesRerecorded).toBe(0);
  });

  /* #4864 — the v1.15 cloning marketing scenes read "My voices" and the
     clone-sample transcript from the Hollow Tide fixtures, not the generic
     test library. */
  it('listVoiceLibrary: serves the Hollow Tide library (cloned voice pinned first) under DEMO_CAPTURE', async () => {
    vi.resetModules();
    vi.stubEnv('VITE_USE_MOCKS', 'true');
    vi.stubEnv('VITE_DEMO_CAPTURE', '1');
    const { api } = await import('./api');

    const { voices } = await api.listVoiceLibrary();
    expect(voices[0].voiceUuid).toBe('lib-clone-marin-vale');
    expect(voices[0].provenance).toBe('cloned');
    expect(voices.map((v) => v.name)).not.toContain('Mum (cloned)');
  });

  it('listVoiceLibrary: keeps the generic fixtures outside DEMO_CAPTURE', async () => {
    vi.resetModules();
    vi.stubEnv('VITE_USE_MOCKS', 'true');
    vi.stubEnv('VITE_DEMO_CAPTURE', '0');
    const { api } = await import('./api');

    const { voices } = await api.listVoiceLibrary();
    expect(voices.map((v) => v.voiceUuid)).toContain('lib-cloned-demo');
    expect(voices.map((v) => v.voiceUuid)).not.toContain('lib-clone-marin-vale');
  });

  /* #5314 — since #5156 the phase chip reads "Starting…" until a phase event
     names a model; the frozen analysing pose must name one. */
  it('analyseManuscript: the frozen pose names the model on its phase event (#5314)', async () => {
    vi.resetModules();
    vi.stubEnv('VITE_USE_MOCKS', 'true');
    vi.stubEnv('VITE_DEMO_CAPTURE', '1');
    const { api } = await import('./api');

    const onPhase = vi.fn();
    void api.analyseManuscript('mns_hollow-tide-3', { onPhase });
    await Promise.resolve();

    expect(onPhase).toHaveBeenCalledTimes(1);
    expect(onPhase.mock.calls[0][0].model).toBe('qwen3.5:4b');
    // Every phase up to phaseId (1) is named, so the passed Phase 0 card isn't "Starting…".
    expect(onPhase.mock.calls[0][0].phaseModels).toEqual({ 0: 'qwen3.5:4b', 1: 'qwen3.5:4b' });
  });

  it('cloneVoiceSample: returns the Hollow Tide transcript under DEMO_CAPTURE, and the canned one otherwise', async () => {
    vi.resetModules();
    vi.stubEnv('VITE_USE_MOCKS', 'true');
    vi.stubEnv('VITE_DEMO_CAPTURE', '1');
    const { HOLLOW_TIDE_CLONE_TRANSCRIPT } = await import('../mocks/marketing/hollow-tide');
    const capture = await import('./api');
    expect((await capture.api.cloneVoiceSample(new FormData())).transcript).toBe(
      HOLLOW_TIDE_CLONE_TRANSCRIPT,
    );

    vi.resetModules();
    vi.stubEnv('VITE_DEMO_CAPTURE', '0');
    const plain = await import('./api');
    expect((await plain.api.cloneVoiceSample(new FormData())).transcript).toBe(
      'the quick brown fox jumped',
    );
  });
});

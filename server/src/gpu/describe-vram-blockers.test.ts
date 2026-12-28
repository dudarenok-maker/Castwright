import { describe, it, expect } from 'vitest';
import { describeVramBlockers } from './describe-vram-blockers.js';

describe('describeVramBlockers', () => {
  it('#5000: names a resident Coqui XTTS and where its Stop button is', () => {
    const out = describeVramBlockers({ coquiLoaded: true });
    expect(out).toHaveLength(1);
    expect(out[0].model).toBe('Coqui XTTS');
    expect(out[0].remedy).toContain('Stop Coqui XTTS');
    expect(out[0].remedy).toContain('Voice engines loaded');
  });

  it('#5000: tells the user to wait, never to Stop Coqui, while a render is in flight', () => {
    for (const blockedOpIsRender of [false, true]) {
      const out = describeVramBlockers({ coquiLoaded: true, generationActive: true, blockedOpIsRender });
      expect(out).toHaveLength(1);
      expect(out[0].model).toBe('Coqui XTTS');
      expect(out[0].remedy).toMatch(/wait for the render to finish, or pause it/);
      expect(out[0].remedy).not.toContain('Stop');
    }
  });

  it('#5000: a repair-only Coqui blocker says wait for the repair, never "pause" or Stop', () => {
    const out = describeVramBlockers({ coquiLoaded: true, generationActive: true, repairOnly: true });
    expect(out).toEqual([
      { model: 'Coqui XTTS', remedy: 'A chapter repair is in progress and may be using it — wait for it to finish, then try again.' },
    ]);
  });

  it('#5000: a Coqui reported on the CPU holds no VRAM and is not listed', () => {
    expect(describeVramBlockers({ coquiLoaded: true, coquiDevice: 'cpu' })).toEqual([]);
    expect(describeVramBlockers({ coquiLoaded: true, coquiDevice: 'cuda' }).map((b) => b.model)).toEqual(['Coqui XTTS']);
  });

  it('#5000: when the blocked op is itself Coqui the remedy is wait-if-busy or free memory, no Stop', () => {
    const out = describeVramBlockers({ coquiLoaded: true, blockedEngine: 'coqui' });
    expect(out).toHaveLength(1);
    expect(out[0].model).toBe('Coqui XTTS');
    expect(out[0].remedy).not.toContain('Stop');
    expect(out[0].remedy).toContain('wait for it to finish');
    expect(describeVramBlockers({ coquiLoaded: true, blockedEngine: 'qwen' })[0].remedy).toContain('Stop Coqui XTTS');
  });

  it('#5000: a Coqui op that is itself the render/repair is not told to wait for itself', () => {
    const out = describeVramBlockers({
      coquiLoaded: true,
      coquiDevice: 'cuda',
      blockedEngine: 'coqui',
      generationActive: true,
      repairOnly: true,
      blockedOpIsRender: true,
    });
    expect(out).toHaveLength(1);
    expect(out[0].remedy).toContain('free graphics memory used by other programs');
    expect(out[0].remedy).not.toContain('repair is in progress');
    expect(out[0].remedy).not.toContain('Stop');
  });

  it('#5000: a Coqui audition during a render still gets the render-wait wording', () => {
    const out = describeVramBlockers({
      coquiLoaded: true,
      blockedEngine: 'coqui',
      generationActive: true,
      blockedOpIsRender: false,
    });
    expect(out[0].remedy).toMatch(/wait for the render to finish, or pause it/);
  });

  it('#5000: does not name Coqui when it is not loaded', () => {
    expect(describeVramBlockers({ coquiLoaded: false })).toEqual([]);
    expect(describeVramBlockers({})).toEqual([]);
  });

  it('names Kokoro with the preload-setting remedy when Preload Kokoro IS on', () => {
    /* Kokoro DOES have a Stop pill (Task 10, #1839) — but when it's the
       eagerly-resident fallback gated by the "Preload Kokoro at startup"
       setting, stopping it only frees the VRAM until the sidecar next
       restarts. The durable, actionable remedy is the setting, not the
       button. */
    const out = describeVramBlockers({ kokoroLoaded: true, kokoroPreload: true });
    expect(out).toEqual([
      { model: 'Kokoro', remedy: 'Turn off "Preload Kokoro at startup" in settings.' },
    ]);
  });

  it('#4066: never tells the user to turn off Preload Kokoro when it is already off — names the Stop control instead', () => {
    /* Kokoro loads on demand (a render that fell back to it) with preload
       off — the default. The old copy said "Turn off Preload Kokoro" anyway. */
    for (const kokoroPreload of [false, undefined]) {
      const out = describeVramBlockers({ kokoroLoaded: true, kokoroPreload });
      expect(out).toHaveLength(1);
      expect(out[0].remedy).not.toMatch(/Preload Kokoro/);
      expect(out[0].remedy).toBe('Press "Stop Kokoro" in the "Voice engines loaded" row under the top bar.');
    }
  });

  it('#4066: does not name a CPU-resident Kokoro — it holds no GPU memory', () => {
    expect(describeVramBlockers({ kokoroLoaded: true, kokoroDevice: 'cpu' })).toEqual([]);
  });

  it('#4066: names the standard Qwen model as in use by a render when a render is in flight', () => {
    /* The auto-free declines during a render (it would unload the model the
       render is using), so the honest remedy is to wait or pause. */
    const out = describeVramBlockers({ qwenLoaded: true, generationActive: true });
    expect(out).toEqual([
      {
        model: 'The standard Qwen voice model',
        remedy: 'It is in use by the chapter render in progress — wait for the render to finish, or pause it, then try again.',
      },
    ]);
  });

  it('#4075: a repair-only blocker says wait for the repair, never "pause"', () => {
    const qwen = describeVramBlockers({ qwenLoaded: true, generationActive: true, repairOnly: true });
    expect(qwen).toEqual([
      {
        model: 'The standard Qwen voice model',
        remedy: 'It is in use by the chapter repair in progress — wait for it to finish, then try again.',
      },
    ]);
    const kokoro = describeVramBlockers({ kokoroLoaded: true, generationActive: true, repairOnly: true });
    expect(kokoro).toEqual([
      { model: 'Kokoro', remedy: 'A chapter repair is in progress and may be using it — wait for it to finish, then try again.' },
    ]);
    for (const b of [...qwen, ...kokoro]) expect(b.remedy).not.toMatch(/pause|render/i);
  });

  it('#4075: repairOnly is ignored without generationActive, and a render keeps the render wording', () => {
    expect(describeVramBlockers({ kokoroLoaded: true, repairOnly: true })[0].remedy).toMatch(/Stop Kokoro/);
    expect(describeVramBlockers({ qwenLoaded: true, generationActive: true, repairOnly: false })[0].remedy).toMatch(
      /render in progress — wait for the render to finish, or pause it/,
    );
  });

  it('#4066: never advises stopping Kokoro while a render is in flight — Stop would kill a fallback line', () => {
    for (const kokoroPreload of [false, true]) {
      const out = describeVramBlockers({ kokoroLoaded: true, kokoroPreload, generationActive: true });
      expect(out).toHaveLength(1);
      expect(out[0].remedy).not.toMatch(/Stop Kokoro|Turn off/);
      expect(out[0].remedy).toMatch(/wait for the render to finish, or pause it/);
    }
  });

  it('#4066: does not name the render as holding the Qwen model when the blocked op is the render itself', () => {
    expect(describeVramBlockers({ qwenLoaded: true, generationActive: true, blockedOpIsRender: true })).toEqual([]);
  });

  it('#4079: a refused render-own synth still reads true after the Kokoro exception — Kokoro may be back (fallback line), wait/pause', () => {
    const out = describeVramBlockers({ kokoroLoaded: true, generationActive: true, blockedOpIsRender: true });
    expect(out).toHaveLength(1);
    expect(out[0].remedy).toMatch(/wait for the render to finish, or pause it/);
  });

  it('#5162: a splice/QA repair whose own synth is refused names Kokoro and its remedy, not a wait for itself', () => {
    const own = {
      kokoroLoaded: true,
      kokoroDevice: 'cuda',
      generationActive: true,
      repairOnly: true,
      repairCount: 1,
      blockedOpIsRender: true,
    };
    for (const kokoroPreload of [false, undefined]) {
      const out = describeVramBlockers({ ...own, kokoroPreload });
      expect(out).toHaveLength(1);
      expect(out[0].model).toBe('Kokoro');
      expect(out[0].remedy).toBe('Press "Stop Kokoro" in the "Voice engines loaded" row under the top bar.');
      expect(out[0].remedy).not.toContain('repair is in progress');
    }
    expect(describeVramBlockers({ ...own, kokoroPreload: true })[0].remedy).toBe(
      'Turn off "Preload Kokoro at startup" in settings.',
    );
    expect(describeVramBlockers({ ...own, kokoroDevice: 'cpu' })).toEqual([]);
  });

  it('#5162: with a second repair also in flight, the refused repair is told to wait, never to Stop Kokoro', () => {
    const own = { kokoroLoaded: true, kokoroDevice: 'cuda', generationActive: true, repairOnly: true, blockedOpIsRender: true };
    for (const repairCount of [2, undefined]) {
      const out = describeVramBlockers({ ...own, repairCount });
      expect(out).toHaveLength(1);
      expect(out[0].remedy).toMatch(/repair is in progress.*wait for it to finish/);
      expect(out[0].remedy).not.toContain('Stop Kokoro');
    }
  });

  const kokoroOpOnGpu = { kokoroLoaded: true, kokoroDevice: 'cuda', blockedEngine: 'kokoro' };
  const freeMemory =
    'If it is busy, wait for it to finish; otherwise free graphics memory used by other programs, or attach a second GPU.';

  it('#5180: a refused Kokoro op with nothing in flight is told to free memory, never to Stop or turn off Kokoro', () => {
    for (const kokoroPreload of [false, true, undefined]) {
      expect(describeVramBlockers({ ...kokoroOpOnGpu, kokoroPreload })).toEqual([{ model: 'Kokoro', remedy: freeMemory }]);
    }
  });

  it("#5180: a Kokoro op that is the render's own synth is not told to wait for itself", () => {
    const out = describeVramBlockers({ ...kokoroOpOnGpu, generationActive: true, repairOnly: false, blockedOpIsRender: true });
    expect(out).toEqual([{ model: 'Kokoro', remedy: freeMemory }]);
    expect(out[0].remedy).not.toContain('in progress');
  });

  it("#5180: a Kokoro op that is a repair's own synth is not told to wait for itself, however many repairs are registered", () => {
    for (const repairCount of [undefined, 1, 2]) {
      const out = describeVramBlockers({
        ...kokoroOpOnGpu,
        generationActive: true,
        repairOnly: true,
        repairCount,
        blockedOpIsRender: true,
      });
      expect(out).toEqual([{ model: 'Kokoro', remedy: freeMemory }]);
      expect(out[0].remedy).not.toContain('in progress');
    }
  });

  it('#5180: a Kokoro audition during a render still gets the render-wait wording', () => {
    const out = describeVramBlockers({ ...kokoroOpOnGpu, generationActive: true, blockedOpIsRender: false });
    expect(out).toHaveLength(1);
    expect(out[0].remedy).toMatch(/wait for the render to finish, or pause it/);
  });

  it('#5180: a refused Kokoro op does not list a CPU-resident Kokoro', () => {
    expect(describeVramBlockers({ ...kokoroOpOnGpu, kokoroDevice: 'cpu', kokoroPreload: false })).toEqual([]);
  });

  it('#5180: a Qwen or Coqui op is still told to Stop an on-GPU Kokoro', () => {
    for (const blockedEngine of ['qwen', 'coqui']) {
      expect(describeVramBlockers({ ...kokoroOpOnGpu, blockedEngine, kokoroPreload: false })).toEqual([
        { model: 'Kokoro', remedy: 'Press "Stop Kokoro" in the "Voice engines loaded" row under the top bar.' },
      ]);
    }
  });

  it('#5180: a non-Kokoro repair op with a second repair in flight still gets the repair wait', () => {
    for (const blockedEngine of ['qwen', 'coqui', undefined]) {
      expect(
        describeVramBlockers({
          kokoroLoaded: true,
          kokoroDevice: 'cuda',
          blockedEngine,
          generationActive: true,
          repairOnly: true,
          repairCount: 2,
          blockedOpIsRender: true,
        }),
      ).toEqual([
        { model: 'Kokoro', remedy: 'A chapter repair is in progress and may be using it — wait for it to finish, then try again.' },
      ]);
    }
  });

  it('#5000: lists Coqui first, then Kokoro, when both are resident', () => {
    const out = describeVramBlockers({ coquiLoaded: true, kokoroLoaded: true });
    expect(out.map((b) => b.model)).toEqual(['Coqui XTTS', 'Kokoro']);
  });

  it('never names a Qwen base — admission frees those itself', () => {
    /* Task 8's lever already handles an idle Qwen tier, so telling the user to go
       do it by hand would be noise. */
    expect(describeVramBlockers({ qwenLoaded: true, qwenBase17Loaded: true })).toEqual([]);
  });

  it('returns nothing when the sidecar reported nothing resident', () => {
    expect(describeVramBlockers({})).toEqual([]);
  });

  it('names an in-progress voice design as a blocker (#2678)', () => {
    /* While genuinely in-flight (a design forward actively computing), there
       is no auto-evict at all — same as a resident Qwen base or Coqui mid-
       forward. Once merely resident-and-idle, the sidecar's own admission
       ladder DOES auto-evict it (ttl 0) as a side effect of the next
       admission attempt — but that's a side effect of a later retry, not of
       the request that has already been denied, so "wait it out" is still
       the whole correct remedy either way. */
    const out = describeVramBlockers({ qwenDesignResident: true });
    expect(out).toEqual([
      {
        model: 'A voice design',
        remedy: 'Wait for the in-progress voice design to finish — it frees automatically once idle.',
      },
    ]);
  });
});

describe('describeVramBlockers names a base a live design or mint holds (#4533)', () => {
  it('a live design with the standard base resident: names it with a wait-for-the-design remedy', () => {
    expect(describeVramBlockers({ designInFlight: true, qwenLoaded: true })).toEqual([
      {
        model: 'The standard Qwen voice model',
        remedy: 'It is in use by the voice design in progress — wait for the design to finish, then try again.',
      },
    ]);
  });

  it('a live mint with the Quality base resident: names it with a wait-for-the-variant remedy', () => {
    expect(describeVramBlockers({ mintInFlight: true, qwenBase17Loaded: true })).toEqual([
      {
        model: 'The Quality Qwen voice model',
        remedy: 'It is in use by the voice variant being made — wait for the variant to finish, then try again.',
      },
    ]);
  });

  it('names nothing when the held base is not resident, or nothing is in flight', () => {
    expect(describeVramBlockers({ designInFlight: true })).toEqual([]);
    expect(describeVramBlockers({ mintInFlight: true, qwenLoaded: true })).toEqual([]);
    expect(describeVramBlockers({ qwenLoaded: true, qwenBase17Loaded: true })).toEqual([]);
  });

  it('does not double-name a base the render rule already named', () => {
    const out = describeVramBlockers({ generationActive: true, designInFlight: true, qwenLoaded: true });
    expect(out.map((b) => b.model)).toEqual(['The standard Qwen voice model']);
  });
});

describe('describeVramBlockers — the other Qwen tier of a refused Qwen op (#6417)', () => {
  const both = { qwenLoaded: true, qwenBase17Loaded: true, blockedEngine: 'qwen' } as const;

  it.each([
    ['1.7b', 'The standard Qwen voice model', '"Qwen"'],
    ['0.6b', 'The Quality Qwen voice model', '"Qwen 1.7B"'],
  ] as const)('a refused %s op lists %s with its Stop control', (blockedQwenTier, model, control) => {
    expect(describeVramBlockers({ ...both, blockedQwenTier })).toEqual([
      { model, remedy: `If it is busy, wait for it to finish; otherwise press Stop on ${control} in the Status menu.` },
    ]);
  });

  it('lists nothing when the other tier is not resident, or the refused tier is unknown', () => {
    expect(describeVramBlockers({ qwenBase17Loaded: true, blockedEngine: 'qwen', blockedQwenTier: '1.7b' })).toEqual([]);
    expect(describeVramBlockers(both)).toEqual([]);
  });

  it("during a render, the render's own synth is told to pause before pressing Stop", () => {
    const out = describeVramBlockers({ ...both, blockedQwenTier: '1.7b', generationActive: true, blockedOpIsRender: true });
    expect(out.map((b) => b.model)).toEqual(['The standard Qwen voice model']);
    expect(out[0].remedy).toMatch(/pause the render, press Stop on "Qwen"/);
  });

  it('during a repair, waits — unless the refused op is the only repair’s own synth', () => {
    const repair = { ...both, blockedQwenTier: '0.6b', generationActive: true, repairOnly: true } as const;
    const own = describeVramBlockers({ ...repair, blockedOpIsRender: true, repairCount: 1 });
    expect(own[0].remedy).toMatch(/press Stop on "Qwen 1\.7B"/);
    const second = describeVramBlockers({ ...repair, blockedOpIsRender: true, repairCount: 2 });
    expect(second[0].remedy).not.toMatch(/Stop/);
  });
});

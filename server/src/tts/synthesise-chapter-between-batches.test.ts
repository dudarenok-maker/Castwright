/* #6728 — `betweenBatches`, the hook the batch loop awaits between two work
   items while nothing is in flight. With no title beat the first sentence is the
   sample-rate anchor, synthesised before the pool, so N sentences make N-1 work
   items. */

import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  synthesiseChapter,
  type CastCharacter,
  type SynthesiseChapterOpts,
} from './synthesise-chapter.js';
import type { SentenceOutput } from '../handoff/schemas.js';
import type { SynthesizeInput, SynthesizeOutput, TtsProvider } from './index.js';

const cast: CastCharacter[] = [
  { id: 'narrator', name: 'Narrator' },
  { id: 'cara', name: 'Cara', gender: 'female', ttsEngine: 'coqui' },
];

function sentence(id: number, characterId: string, text: string): SentenceOutput {
  return { id, chapterId: 7, characterId, text };
}

const narratorLines = (...texts: string[]): SentenceOutput[] =>
  texts.map((t, i) => sentence(i + 1, 'narrator', t));

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function makeProvider(synth?: (input: SynthesizeInput) => Promise<void>): TtsProvider {
  return {
    synthesize: vi.fn(async (input: SynthesizeInput): Promise<SynthesizeOutput> => {
      await synth?.(input);
      return { pcm: Buffer.alloc(2), sampleRate: 24000, mimeType: 'audio/pcm' };
    }),
  };
}

function run(sentences: SentenceOutput[], extra: Partial<SynthesiseChapterOpts>) {
  return synthesiseChapter({
    sentences,
    cast,
    provider: makeProvider(),
    modelKey: 'kokoro-v1',
    engine: 'kokoro',
    groupHeartbeatMs: 0,
    ...extra,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('synthesiseChapter betweenBatches (#6728)', () => {
  it('runs before every work item but the first, after the previous result landed, naming the next engine', async () => {
    const events: string[] = [];
    const provider = makeProvider();

    await run(
      [
        sentence(1, 'narrator', 'anchor line.'),
        sentence(2, 'narrator', 'first item.'),
        sentence(3, 'cara', 'second item.'),
        sentence(4, 'narrator', 'third item.'),
      ],
      {
        provider,
        resolveForEngine: () => ({ provider, modelKey: 'kokoro-v1' }),
        onGroupComplete: ({ group }) => events.push(`done:${group.index}`),
        betweenBatches: async ({ nextEngine }) => {
          events.push(`between:${nextEngine}`);
        },
      },
    );

    expect(events).toEqual([
      'done:0',
      'done:1',
      'between:coqui',
      'done:2',
      'between:kokoro',
      'done:3',
    ]);
  });

  it('at width 2 waits for the pool to drain, and starts nothing while it runs', async () => {
    let inFlight = 0;
    let hookRunning = false;
    const inFlightAtHook: number[] = [];
    const startedDuringHook: string[] = [];
    const provider = makeProvider(async (input) => {
      if (hookRunning) startedDuringHook.push(input.text);
      inFlight += 1;
      await sleep(input.text.includes('slow') ? 40 : 1);
      inFlight -= 1;
    });

    await run(narratorLines('anchor line.', 'slow item.', 'second item.', 'third item.'), {
      provider,
      sentenceConcurrency: 2,
      betweenBatches: async () => {
        inFlightAtHook.push(inFlight);
        hookRunning = true;
        await sleep(15);
        hookRunning = false;
      },
    });

    expect(inFlightAtHook).toEqual([0, 0]);
    expect(startedDuringHook).toEqual([]);
  });

  it('logs a plain Error once and finishes the chapter', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const provider = makeProvider();

    const result = await run(narratorLines('anchor line.', 'first item.', 'second item.'), {
      provider,
      betweenBatches: async () => {
        throw new Error('recycle refused');
      },
    });

    expect(provider.synthesize).toHaveBeenCalledTimes(3);
    expect(result.segments).toHaveLength(3);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('chapter 7');
    expect(warn.mock.calls[0][0]).toContain('recycle refused');
  });

  it('propagates an AbortError from the hook and starts no further item', async () => {
    const provider = makeProvider();

    await expect(
      run(narratorLines('anchor line.', 'first item.', 'second item.', 'third item.'), {
        provider,
        sentenceConcurrency: 2,
        betweenBatches: async () => {
          throw new DOMException('paused', 'AbortError');
        },
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    await sleep(5);

    expect(provider.synthesize).toHaveBeenCalledTimes(2);
  });

  it('rejects with AbortError when the signal aborts while the hook runs', async () => {
    const provider = makeProvider();
    const controller = new AbortController();

    await expect(
      run(narratorLines('anchor line.', 'first item.', 'second item.'), {
        provider,
        signal: controller.signal,
        betweenBatches: async () => {
          controller.abort();
        },
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(provider.synthesize).toHaveBeenCalledTimes(2);
  });
});

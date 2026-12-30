import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';

import { readPrompt } from '../config/prompts.js';
import { createStage2ShapeLatch, resolveStage2Shape } from './stage2-output-shape.js';
import { hasWrappedLines } from './wrapped-lines.js';
import { UNIT_LANGUAGES } from './stage2-units.js';

vi.mock('../config/prompts.js', () => ({ readPrompt: vi.fn() }));

const readPromptMock = vi.mocked(readPrompt);

function promptState(isForked: boolean) {
  return { id: 'prompt.sentenceAttribution', text: 't', defaultText: 't', isForked };
}

describe('resolveStage2Shape', () => {
  let log: MockInstance<typeof console.log>;

  beforeEach(() => {
    readPromptMock.mockReset();
    readPromptMock.mockResolvedValue(promptState(false));
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    log.mockRestore();
  });

  const skipLines = () =>
    log.mock.calls
      .map((args) => String(args[0]))
      .filter((line) => line.startsWith('[analysis:stage2-units]'));

  it.each([
    ['compact', 'en', 'units'],
    ['compact', 'en-GB', 'units'],
    ['shadow', 'en', 'shadow'],
  ])('knob %s with language %s resolves to %s', async (knob, language, shape) => {
    await expect(resolveStage2Shape(knob, language, 'local', true, createStage2ShapeLatch())).resolves.toBe(
      shape,
    );
    expect(readPromptMock).toHaveBeenCalledWith('prompt.sentenceAttribution');
    expect(skipLines()).toEqual([]);
  });

  it.each(['compact', 'shadow'])(
    'keeps full text for Japanese on Gemini with knob %s, and says which engine',
    async (knob) => {
      await expect(
        resolveStage2Shape(knob, 'ja', 'gemini', true, createStage2ShapeLatch()),
      ).resolves.toBe('full');
      expect(skipLines()).toEqual(['[analysis:stage2-units] skipped: language=ja engine=gemini']);
    },
  );

  it.each([
    ['local', 'en', 'units'],
    ['local', 'de', 'units'],
    ['local', 'es', 'units'],
    ['local', 'fr', 'units'],
    ['local', 'ja', 'units'],
    ['local', 'zh', 'units'],
    ['local', 'ru', 'units'],
    ['gemini', 'en', 'units'],
    ['gemini', 'de', 'units'],
    ['gemini', 'es', 'units'],
    ['gemini', 'fr', 'units'],
    ['gemini', 'ja', 'full'],
    ['gemini', 'zh', 'full'],
    ['gemini', 'ru', 'full'],
    ['openai', 'en', 'units'],
    ['openai', 'de', 'full'],
    ['openai', 'es', 'full'],
    ['openai', 'fr', 'full'],
    ['openai', 'ja', 'full'],
    ['openai', 'zh', 'full'],
    ['openai', 'ru', 'full'],
  ] as const)('resolves %s with language %s to %s', async (engine, language, shape) => {
    await expect(
      resolveStage2Shape('compact', language, engine, true, createStage2ShapeLatch()),
    ).resolves.toBe(shape);
  });

  it.each([
    ['local', 'compact', 'units'],
    ['local', 'shadow', 'shadow'],
    ['gemini', 'compact', 'units'],
    ['gemini', 'shadow', 'shadow'],
    ['openai', 'compact', 'units'],
    ['openai', 'shadow', 'shadow'],
  ] as const)('gives English on %s with knob %s the shape %s', async (engine, knob, shape) => {
    await expect(
      resolveStage2Shape(knob, 'en', engine, true, createStage2ShapeLatch()),
    ).resolves.toBe(shape);
  });

  it('knob full returns full without reading the prompt or logging', async () => {
    await expect(resolveStage2Shape('full', 'en', 'local', true, createStage2ShapeLatch())).resolves.toBe(
      'full',
    );
    expect(readPromptMock).not.toHaveBeenCalled();
    expect(skipLines()).toEqual([]);
  });

  it('skips a language outside UNIT_LANGUAGES, logging once per latch', async () => {
    const latch = createStage2ShapeLatch();
    await expect(resolveStage2Shape('compact', 'ru', 'gemini', true, latch)).resolves.toBe('full');
    await expect(resolveStage2Shape('compact', 'ru', 'gemini', true, latch)).resolves.toBe('full');
    expect(skipLines()).toEqual(['[analysis:stage2-units] skipped: language=ru engine=gemini']);
    expect(readPromptMock).not.toHaveBeenCalled();
  });

  it('skips a language with no quote-rules table', async () => {
    await expect(resolveStage2Shape('compact', 'xx', 'local', true, createStage2ShapeLatch())).resolves.toBe(
      'full',
    );
    expect(skipLines()).toEqual(['[analysis:stage2-units] skipped: language=xx engine=local']);
  });

  it('skips when the structure engine is off, logging once per latch', async () => {
    const latch = createStage2ShapeLatch();
    await expect(resolveStage2Shape('compact', 'en', 'local', false, latch)).resolves.toBe('full');
    await expect(resolveStage2Shape('compact', 'en', 'local', false, latch)).resolves.toBe('full');
    expect(skipLines()).toEqual([
      '[analysis:stage2-units] skipped: analyzer.structure.enabled is off',
    ]);
    expect(readPromptMock).not.toHaveBeenCalled();
  });

  it('skips a forked prompt, reading it once and logging once per latch', async () => {
    readPromptMock.mockResolvedValue(promptState(true));
    const latch = createStage2ShapeLatch();
    await expect(resolveStage2Shape('compact', 'en', 'local', true, latch)).resolves.toBe('full');
    await expect(resolveStage2Shape('compact', 'en', 'local', true, latch)).resolves.toBe('full');
    expect(readPromptMock).toHaveBeenCalledTimes(1);
    expect(skipLines()).toEqual([
      '[analysis:stage2-units] skipped: prompt.sentenceAttribution is forked',
    ]);
  });

  it('reads the prompt once when calls on one latch overlap', async () => {
    const latch = createStage2ShapeLatch();
    await expect(
      Promise.all([
        resolveStage2Shape('compact', 'en', 'local', true, latch),
        resolveStage2Shape('compact', 'en', 'local', true, latch),
      ]),
    ).resolves.toEqual(['units', 'units']);
    expect(readPromptMock).toHaveBeenCalledTimes(1);
  });

  it('logs again on a second latch', async () => {
    await resolveStage2Shape('compact', 'ru', 'gemini', true, createStage2ShapeLatch());
    await resolveStage2Shape('compact', 'ru', 'gemini', true, createStage2ShapeLatch());
    expect(skipLines()).toEqual([
      '[analysis:stage2-units] skipped: language=ru engine=gemini',
      '[analysis:stage2-units] skipped: language=ru engine=gemini',
    ]);
  });

  it('reports only the language reason when the structure engine is also off', async () => {
    await resolveStage2Shape('compact', 'ru', 'gemini', false, createStage2ShapeLatch());
    expect(skipLines()).toEqual(['[analysis:stage2-units] skipped: language=ru engine=gemini']);
  });
});

describe('resolveStage2Shape: the per-engine table and the `units` override (#6180)', () => {
  const table = { ...UNIT_LANGUAGES };

  beforeEach(() => {
    readPromptMock.mockReset();
    readPromptMock.mockResolvedValue(promptState(false));
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    Object.assign(UNIT_LANGUAGES, table);
    vi.restoreAllMocks();
  });

  const shape = (engine: 'local' | 'gemini' | 'openai') =>
    resolveStage2Shape('compact', 'de', engine, true, createStage2ShapeLatch());

  it.each(['local', 'gemini', 'openai'] as const)(
    'gives a language on the %s list only the short format on that engine alone',
    async (listed) => {
      Object.assign(UNIT_LANGUAGES, { local: ['en'], gemini: ['en'], openai: ['en'] });
      UNIT_LANGUAGES[listed] = ['en', 'de'];
      for (const engine of ['local', 'gemini', 'openai'] as const) {
        await expect(shape(engine)).resolves.toBe(engine === listed ? 'units' : 'full');
      }
    },
  );

  it('keeps full text when the caller names no engine', async () => {
    await expect(
      resolveStage2Shape('compact', 'en', undefined, true, createStage2ShapeLatch()),
    ).resolves.toBe('full');
  });

  const forced = (language: string, structureEnabled: boolean) =>
    resolveStage2Shape('full', language, 'local', structureEnabled, createStage2ShapeLatch(), 'units');

  it('`units` skips the knob and the language list', async () => {
    await expect(forced('de', true)).resolves.toBe('units');
  });

  it('`units` still refuses a language with no quote-rules table', async () => {
    await expect(forced('xx', true)).resolves.toBe('full');
  });

  it('`units` still refuses with the structure engine off', async () => {
    await expect(forced('de', false)).resolves.toBe('full');
  });

  it('`units` still refuses a forked attribution prompt', async () => {
    readPromptMock.mockResolvedValue(promptState(true));
    await expect(forced('de', true)).resolves.toBe('full');
  });
});

describe('hasWrappedLines', () => {
  /* One sentence per paragraph, each on one line. */
  const PROSE = Array.from({ length: 40 }, (_, i) => `He walked to door number ${i}.`);
  /* The same sentence hard-wrapped over two lines. */
  const WRAPPED = 'She had never once thought about how she\nwas going to get out again.';

  it('is false for one paragraph per line, with or without blank lines', () => {
    expect(hasWrappedLines(PROSE.join('\n'))).toBe(false);
    expect(hasWrappedLines(PROSE.join('\n\n'))).toBe(false);
  });

  it.each([
    ['lines that carry on in lowercase', [WRAPPED, WRAPPED, WRAPPED].join('\n\n')],
    ['CRLF line ends', [WRAPPED, WRAPPED, WRAPPED].join('\n\n').replaceAll('\n', '\r\n')],
    ['a blank line between the printed lines', [WRAPPED, WRAPPED, WRAPPED].join('\n').replaceAll('\n', '\n\n')],
    ['hyphenated line ends', Array(3).fill('It was some-\nthing else.').join('\n')],
    ['a carry-on behind a quote mark and a parser tag', Array(3).fill('He turned to the\n[excited] “window and ran.').join('\n')],
  ])('is true for %s', (_name, body) => {
    expect(hasWrappedLines(body)).toBe(true);
  });

  it('is true when most lines run into the next one, even before a capital', () => {
    const lines = Array.from({ length: 12 }, (_, i) => `Shall I compare thee to day ${i},`);
    expect(hasWrappedLines(lines.join('\n'))).toBe(true);
  });

  it('is false for one or two stray breaks', () => {
    expect(hasWrappedLines([...PROSE, WRAPPED].join('\n'))).toBe(false);
    expect(hasWrappedLines([...PROSE, WRAPPED, WRAPPED].join('\n'))).toBe(false);
  });

  /* Each of these sits just under one threshold, so loosening it turns it red. */
  it('is false for three carry-ons that are under 2% of the line pairs', () => {
    const long = Array.from({ length: 5 }, () => PROSE).flat();
    expect(hasWrappedLines([...long, WRAPPED, WRAPPED, WRAPPED].join('\n\n'))).toBe(false);
  });

  it('is false for eight run-on lines that are under 20% of the line pairs', () => {
    const verse = Array.from({ length: 10 }, (_, i) => `Shall I compare thee to day ${i},`);
    expect(hasWrappedLines([...verse, ...PROSE, ...PROSE].join('\n'))).toBe(false);
  });

  it('is false for seven run-on lines, however large their share', () => {
    const lines = Array.from({ length: 8 }, (_, i) => `Shall I compare thee to day ${i},`);
    expect(hasWrappedLines(lines.join('\n'))).toBe(false);
  });

  it('does not read a parser tag before a capital as a lowercase start', () => {
    const body = Array(3).fill('The list of things\n\n[excited] Then he ran.').join('\n\n');
    expect(hasWrappedLines(body)).toBe(false);
  });

  it('does not read a parser tag at a line end as the end of the line', () => {
    const body = Array(3).fill('She turned to the [sighs]\nwindow and ran.').join('\n\n');
    expect(hasWrappedLines(body)).toBe(true);
  });

  it('is false for a short verse in a normal chapter', () => {
    const verse = 'Twinkle, twinkle, little bat,\nHow I wonder where you are,\nUp above the world so high,\nLike a tea-tray in the sky.';
    expect(hasWrappedLines([...PROSE, verse, ...PROSE].join('\n\n'))).toBe(false);
  });

  it('is false for unended lines set apart by blank lines (a list, a contents page)', () => {
    const list = Array.from({ length: 20 }, (_, i) => `Part ${i}`);
    expect(hasWrappedLines(list.join('\n\n'))).toBe(false);
  });

  it('is false for dialogue lines that end their quotation', () => {
    const talk = Array.from({ length: 12 }, () => '“Where did you go?” “Nowhere at all”\n“Nowhere,” she said.');
    expect(hasWrappedLines(talk.join('\n'))).toBe(false);
  });
});

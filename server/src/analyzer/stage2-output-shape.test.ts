import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';

import { readPrompt } from '../config/prompts.js';
import { createStage2ShapeLatch, resolveStage2Shape } from './stage2-output-shape.js';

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
    await expect(resolveStage2Shape(knob, language, true, createStage2ShapeLatch())).resolves.toBe(
      shape,
    );
    expect(readPromptMock).toHaveBeenCalledWith('prompt.sentenceAttribution');
    expect(skipLines()).toEqual([]);
  });

  it('knob full returns full without reading the prompt or logging', async () => {
    await expect(resolveStage2Shape('full', 'en', true, createStage2ShapeLatch())).resolves.toBe(
      'full',
    );
    expect(readPromptMock).not.toHaveBeenCalled();
    expect(skipLines()).toEqual([]);
  });

  it('skips a language outside UNIT_LANGUAGES, logging once per latch', async () => {
    const latch = createStage2ShapeLatch();
    await expect(resolveStage2Shape('compact', 'ru', true, latch)).resolves.toBe('full');
    await expect(resolveStage2Shape('compact', 'ru', true, latch)).resolves.toBe('full');
    expect(skipLines()).toEqual(['[analysis:stage2-units] skipped: language=ru']);
    expect(readPromptMock).not.toHaveBeenCalled();
  });

  it('skips a language with no quote-rules table', async () => {
    await expect(resolveStage2Shape('compact', 'xx', true, createStage2ShapeLatch())).resolves.toBe(
      'full',
    );
    expect(skipLines()).toEqual(['[analysis:stage2-units] skipped: language=xx']);
  });

  it('skips when the structure engine is off, logging once per latch', async () => {
    const latch = createStage2ShapeLatch();
    await expect(resolveStage2Shape('compact', 'en', false, latch)).resolves.toBe('full');
    await expect(resolveStage2Shape('compact', 'en', false, latch)).resolves.toBe('full');
    expect(skipLines()).toEqual([
      '[analysis:stage2-units] skipped: analyzer.structure.enabled is off',
    ]);
    expect(readPromptMock).not.toHaveBeenCalled();
  });

  it('skips a forked prompt, reading it once and logging once per latch', async () => {
    readPromptMock.mockResolvedValue(promptState(true));
    const latch = createStage2ShapeLatch();
    await expect(resolveStage2Shape('compact', 'en', true, latch)).resolves.toBe('full');
    await expect(resolveStage2Shape('compact', 'en', true, latch)).resolves.toBe('full');
    expect(readPromptMock).toHaveBeenCalledTimes(1);
    expect(skipLines()).toEqual([
      '[analysis:stage2-units] skipped: prompt.sentenceAttribution is forked',
    ]);
  });

  it('reads the prompt once when calls on one latch overlap', async () => {
    const latch = createStage2ShapeLatch();
    await expect(
      Promise.all([
        resolveStage2Shape('compact', 'en', true, latch),
        resolveStage2Shape('compact', 'en', true, latch),
      ]),
    ).resolves.toEqual(['units', 'units']);
    expect(readPromptMock).toHaveBeenCalledTimes(1);
  });

  it('logs again on a second latch', async () => {
    await resolveStage2Shape('compact', 'ru', true, createStage2ShapeLatch());
    await resolveStage2Shape('compact', 'ru', true, createStage2ShapeLatch());
    expect(skipLines()).toEqual([
      '[analysis:stage2-units] skipped: language=ru',
      '[analysis:stage2-units] skipped: language=ru',
    ]);
  });

  it('reports only the language reason when the structure engine is also off', async () => {
    await resolveStage2Shape('compact', 'ru', false, createStage2ShapeLatch());
    expect(skipLines()).toEqual(['[analysis:stage2-units] skipped: language=ru']);
  });
});

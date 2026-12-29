import { describe, it, expect, vi } from 'vitest';
import { textHashForStale } from '../audio/segments-io.js';
import {
  buildSentenceCues,
  buildLineCues,
  buildWordCues,
  hasUnverifiableTextHash,
  LINE_MAX_DURATION_SEC,
  LINE_MAX_CHARS,
  type SegmentInput,
} from './caption-cues.js';
import { synthesiseChapter } from '../tts/synthesise-chapter.js';
import { extractInlineEmotion } from '../handoff/emotion-from-tags.js';
import { transcribeSegment } from '../tts/transcribe-client.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, readFile: vi.fn(async () => Buffer.from('fake-encoded-audio')) };
});
vi.mock('../tts/mp3.js', () => ({
  decodeAudioToPcm: vi.fn(async () => Buffer.from([0, 0, 1, 0])),
}));
vi.mock('../tts/transcribe-client.js', () => ({
  transcribeSegment: vi.fn(),
}));

const SPEAKERS = { narrator: 'Narrator', mira: 'Mira' };

describe('buildSentenceCues', () => {
  it('emits one cue per segment, including the title beat', () => {
    const segments: SegmentInput[] = [
      { characterId: 'narrator', sentenceIds: [], startSec: 0, endSec: 1.5, kind: 'title' },
      { characterId: 'narrator', sentenceIds: [1], startSec: 1.5, endSec: 3.2 },
      { characterId: 'mira', sentenceIds: [2], startSec: 3.2, endSec: 4.0 },
    ];
    const text = { 1: 'It was a dark night.', 2: 'Who goes there?' };
    const cues = buildSentenceCues(segments, text, SPEAKERS, 'Chapter One');

    expect(cues).toHaveLength(3);
    expect(cues[0]).toEqual({ startSec: 0, endSec: 1.5, text: 'Chapter One' });
    expect(cues[1]).toEqual({
      startSec: 1.5,
      endSec: 3.2,
      text: 'It was a dark night.',
      speaker: 'Narrator',
    });
    expect(cues[2].speaker).toBe('Mira');
  });

  it('throws a clear error when a sentence id has no matching text', () => {
    const segments: SegmentInput[] = [
      { characterId: 'narrator', sentenceIds: [99], startSec: 0, endSec: 1 },
    ];
    expect(() => buildSentenceCues(segments, {}, SPEAKERS, 'Chapter One')).toThrow(/sentence 99/);
  });

  it('throws when a segment textHash no longer matches the current manuscript text (edited-since-render)', () => {
    const segments: SegmentInput[] = [
      {
        characterId: 'narrator',
        sentenceIds: [1],
        startSec: 0,
        endSec: 1,
        textHash: textHashForStale('The original rendered sentence.'),
      },
    ];
    // Text has since been edited in the manuscript but the chapter was
    // never re-rendered — the stored textHash no longer matches.
    const text = { 1: 'An edited sentence the audio never actually said.' };
    expect(() => buildSentenceCues(segments, text, SPEAKERS, 'Chapter One')).toThrow(
      /edited after it last rendered/,
    );
  });

  it('does not throw when textHash matches the current text', () => {
    const original = 'It was a dark night.';
    const segments: SegmentInput[] = [
      { characterId: 'narrator', sentenceIds: [1], startSec: 0, endSec: 1, textHash: textHashForStale(original) },
    ];
    expect(() => buildSentenceCues(segments, { 1: original }, SPEAKERS, 'Chapter One')).not.toThrow();
  });

  it('does not check staleness when textHash is absent (pre-#1105 renders)', () => {
    const segments: SegmentInput[] = [
      { characterId: 'narrator', sentenceIds: [1], startSec: 0, endSec: 1 },
    ];
    expect(() => buildSentenceCues(segments, { 1: 'Anything at all.' }, SPEAKERS, 'Chapter One')).not.toThrow();
  });
});

describe('hasUnverifiableTextHash', () => {
  it('is true when any non-title segment lacks textHash', () => {
    const segments: SegmentInput[] = [
      { characterId: 'narrator', sentenceIds: [1], startSec: 0, endSec: 1, textHash: 'abc' },
      { characterId: 'narrator', sentenceIds: [2], startSec: 1, endSec: 2 },
    ];
    expect(hasUnverifiableTextHash(segments)).toBe(true);
  });

  it('is false when every non-title segment has textHash', () => {
    const segments: SegmentInput[] = [
      { characterId: 'narrator', sentenceIds: [1], startSec: 0, endSec: 1, textHash: 'abc' },
      { characterId: 'narrator', sentenceIds: [2], startSec: 1, endSec: 2, textHash: 'def' },
    ];
    expect(hasUnverifiableTextHash(segments)).toBe(false);
  });

  it('ignores the title beat, which never carries textHash by design', () => {
    const segments: SegmentInput[] = [
      { characterId: 'narrator', sentenceIds: [], startSec: 0, endSec: 1, kind: 'title' },
      { characterId: 'narrator', sentenceIds: [1], startSec: 1, endSec: 2, textHash: 'abc' },
    ];
    expect(hasUnverifiableTextHash(segments)).toBe(false);
  });
});

describe('buildLineCues', () => {
  it('folds consecutive same-speaker sentences into one cue', () => {
    const segments: SegmentInput[] = [
      { characterId: 'narrator', sentenceIds: [1], startSec: 0, endSec: 1 },
      { characterId: 'narrator', sentenceIds: [2], startSec: 1, endSec: 2 },
      { characterId: 'mira', sentenceIds: [3], startSec: 2, endSec: 3 },
    ];
    const text = { 1: 'One.', 2: 'Two.', 3: 'Three?' };
    const cues = buildLineCues(segments, text, SPEAKERS, 'Chapter One');

    expect(cues).toHaveLength(2);
    expect(cues[0]).toEqual({ startSec: 0, endSec: 2, text: 'One. Two.', speaker: 'Narrator' });
    expect(cues[1]).toEqual({ startSec: 2, endSec: 3, text: 'Three?', speaker: 'Mira' });
  });

  it('closes the fold once combined duration exceeds LINE_MAX_DURATION_SEC, even for the same speaker', () => {
    const segments: SegmentInput[] = [
      { characterId: 'narrator', sentenceIds: [1], startSec: 0, endSec: LINE_MAX_DURATION_SEC + 1 },
      { characterId: 'narrator', sentenceIds: [2], startSec: LINE_MAX_DURATION_SEC + 1, endSec: LINE_MAX_DURATION_SEC + 2 },
    ];
    const text = { 1: 'Long sentence.', 2: 'Next.' };
    const cues = buildLineCues(segments, text, SPEAKERS, 'Chapter One');

    // Segment 1 alone already exceeds the cap — it still emits as its own
    // cue (line mode never splits within a sentence), and segment 2 starts
    // a fresh fold rather than joining it.
    expect(cues).toHaveLength(2);
    expect(cues[0].text).toBe('Long sentence.');
    expect(cues[1].text).toBe('Next.');
  });

  it('closes the fold once combined character count exceeds LINE_MAX_CHARS', () => {
    const long = 'x'.repeat(LINE_MAX_CHARS - 5);
    const segments: SegmentInput[] = [
      { characterId: 'narrator', sentenceIds: [1], startSec: 0, endSec: 1 },
      { characterId: 'narrator', sentenceIds: [2], startSec: 1, endSec: 2 },
    ];
    const text = { 1: long, 2: 'This pushes it over the cap.' };
    const cues = buildLineCues(segments, text, SPEAKERS, 'Chapter One');
    expect(cues).toHaveLength(2);
  });

  it('always closes on a speaker change regardless of the caps', () => {
    const segments: SegmentInput[] = [
      { characterId: 'narrator', sentenceIds: [1], startSec: 0, endSec: 0.5 },
      { characterId: 'mira', sentenceIds: [2], startSec: 0.5, endSec: 1 },
    ];
    const text = { 1: 'Hi.', 2: 'Hello.' };
    const cues = buildLineCues(segments, text, SPEAKERS, 'Chapter One');
    expect(cues).toHaveLength(2);
  });

  it('includes the title beat as its own cue', () => {
    const segments: SegmentInput[] = [
      { characterId: 'narrator', sentenceIds: [], startSec: 0, endSec: 1.5, kind: 'title' },
      { characterId: 'narrator', sentenceIds: [1], startSec: 1.5, endSec: 2 },
    ];
    const cues = buildLineCues(segments, { 1: 'Hi.' }, SPEAKERS, 'Chapter One');
    expect(cues[0]).toEqual({ startSec: 0, endSec: 1.5, text: 'Chapter One' });
  });
});

describe('buildWordCues', () => {
  it('drops words before the first body segment and emits a fixed title cue', async () => {
    vi.mocked(transcribeSegment).mockResolvedValue({
      text: '',
      language: 'en',
      avgLogprob: -0.1,
      noSpeechProb: 0.01,
      compressionRatio: 1.0,
      words: [
        { word: 'Chapter', start: 0.1, end: 0.4 }, // inside the title beat — dropped
        { word: 'One.', start: 0.4, end: 0.9 },     // inside the title beat — dropped
        { word: 'It', start: 1.5, end: 1.7 },
        { word: 'begins.', start: 1.7, end: 2.1 },
      ],
    });
    const segments: SegmentInput[] = [
      { characterId: 'narrator', sentenceIds: [], startSec: 0, endSec: 1.5, kind: 'title' },
      { characterId: 'narrator', sentenceIds: [1], startSec: 1.5, endSec: 2.1 },
    ];

    const cues = await buildWordCues('/fake/01-chapter-one.mp3', segments, 'Chapter One');

    expect(cues).toEqual([
      { startSec: 0, endSec: 1.5, text: 'Chapter One' },
      { startSec: 1.5, endSec: 1.7, text: 'It' },
      { startSec: 1.7, endSec: 2.1, text: 'begins.' },
    ]);
  });

  it('requests word timestamps and passes the language hint', async () => {
    vi.mocked(transcribeSegment).mockResolvedValue({
      text: '',
      language: 'ru',
      avgLogprob: -0.1,
      noSpeechProb: 0.01,
      compressionRatio: 1.0,
      words: [{ word: 'Привет.', start: 0, end: 0.5 }],
    });
    const segments: SegmentInput[] = [
      { characterId: 'narrator', sentenceIds: [1], startSec: 0, endSec: 0.5 },
    ];

    await buildWordCues('/fake/01.mp3', segments, 'Chapter One', { language: 'ru' });

    expect(transcribeSegment).toHaveBeenCalledWith(
      expect.any(Buffer),
      16000,
      expect.objectContaining({ wordTimestamps: true, language: 'ru' }),
    );
  });

  it('throws a clear error when the sidecar returns no words', async () => {
    vi.mocked(transcribeSegment).mockResolvedValue({
      text: '',
      language: 'en',
      avgLogprob: null,
      noSpeechProb: null,
      compressionRatio: null,
      words: null,
    });
    const segments: SegmentInput[] = [
      { characterId: 'narrator', sentenceIds: [1], startSec: 0, endSec: 1 },
    ];

    await expect(buildWordCues('/fake/01.mp3', segments, 'Chapter One')).rejects.toThrow(
      /word-level timestamps/i,
    );
  });

  it('throws a clear error when the sidecar returns an empty word list', async () => {
    vi.mocked(transcribeSegment).mockResolvedValue({
      text: '',
      language: 'en',
      avgLogprob: 0.0,
      noSpeechProb: 1.0,
      compressionRatio: 1.0,
      words: [],
    });
    const segments: SegmentInput[] = [
      { characterId: 'narrator', sentenceIds: [1], startSec: 0, endSec: 1 },
    ];

    await expect(buildWordCues('/fake/01.mp3', segments, 'Chapter One')).rejects.toThrow(
      /word-level timestamps/i,
    );
  });
});

/* #6722 — the render hashes a sentence with its voice tags stripped, so the
   segments here come from the real `synthesiseChapter`, not a hand-made hash. */
describe('captions for sentences with voice tags', () => {
  const TAGGED = 'He ran. [sighs] Then he stopped.';
  const BRACKETED = 'The note read [sic] in the margin.';
  const sentences = [
    { id: 1, chapterId: 1, characterId: 'narrator', text: TAGGED },
    { id: 2, chapterId: 1, characterId: 'narrator', text: BRACKETED },
  ];

  async function renderSegments(rendered = sentences): Promise<SegmentInput[]> {
    const { segments } = await synthesiseChapter({
      sentences: rendered,
      cast: [{ id: 'narrator', name: 'Narrator' }],
      provider: {
        synthesize: async () => ({
          pcm: Buffer.alloc(2),
          sampleRate: 24000,
          mimeType: 'audio/pcm',
        }),
      },
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
    });
    return segments;
  }

  const text = { 1: TAGGED, 2: BRACKETED };

  it.each([
    ['sentence', buildSentenceCues, ['He ran. Then he stopped.', BRACKETED]],
    ['line', buildLineCues, [`He ran. Then he stopped. ${BRACKETED}`]],
  ])(
    '%s mode exports without the voice tag and keeps other bracketed text',
    async (_mode, build, expected) => {
      const cues = build(await renderSegments(), text, SPEAKERS, 'Chapter One');
      expect(cues.map((c) => c.text)).toEqual(expected);
    },
  );

  it.each([
    ['sentence', buildSentenceCues],
    ['line', buildLineCues],
  ])('%s mode still refuses a tagged sentence edited after its render', async (_mode, build) => {
    const segments = await renderSegments();
    const edited = { ...text, 1: 'He ran. [sighs] Then he fell.' };
    expect(() => build(segments, edited, SPEAKERS, 'Chapter One')).toThrow(
      /Sentence 1's manuscript text no longer matches/,
    );
  });

  async function captionOf(raw: string): Promise<string> {
    const segments = await renderSegments([
      { id: 1, chapterId: 1, characterId: 'narrator', text: raw },
    ]);
    return buildSentenceCues(segments, { 1: raw }, SPEAKERS, 'Chapter One')[0].text;
  }

  it.each([
    ['inside straight quotes', '"[shouting] Get out!" he cried.', '"Get out!" he cried.'],
    ['inside curly quotes', '“[hesitant] I don’t know…” he said.', '“I don’t know…” he said.'],
    ['inside German quotes', '„[excited] Raus hier!“ rief er.', '„Raus hier!“ rief er.'],
    ['at sentence start', '[sighs] He sat down.', 'He sat down.'],
    ['between sentences', TAGGED, 'He ran. Then he stopped.'],
    ['before a straight closing quote', '"Get out! [shouting]" he cried.', '"Get out!" he cried.'],
    ['before a curly closing quote', '“Get out! [shouting]” he cried.', '“Get out!” he cried.'],
    ['beside the text’s own space', 'He was[emphatic]  very tired.', 'He was very tired.'],
  ])('leaves no stray space for a tag %s', async (_where, raw, expected) => {
    expect(await captionOf(raw)).toBe(expected);
  });

  it.each([
    ['a double space', 'He ran.  Then he stopped.'],
    ['a line break', 'He ran.\nThen he stopped.'],
    ['a no-break space', 'He ran.\u00a0Then he stopped.'],
    ['a trailing space', 'He ran. Then he stopped. '],
  ])('exports an unedited sentence with %s', async (_what, raw) => {
    expect(await captionOf(raw)).toBe('He ran. Then he stopped.');
  });

  /** The captions of a chapter rendered from `rendered` whose text now reads `current`. */
  async function exportAfter(rendered: string, current: string) {
    const segments = await renderSegments([
      { id: 1, chapterId: 1, characterId: 'narrator', text: rendered },
    ]);
    return buildSentenceCues(segments, { 1: current }, SPEAKERS, 'Chapter One');
  }

  const QUOTED = '“[excited] Run!” he said.';

  it.each([
    ['rendered tagged, then saved', QUOTED, extractInlineEmotion(QUOTED).text],
    ['saved, then rendered', extractInlineEmotion(QUOTED).text, extractInlineEmotion(QUOTED).text],
    ['saved, then tagged by hand', extractInlineEmotion(QUOTED).text, QUOTED],
    ['a tag added inside a quote', '“Run!” he said.', QUOTED],
    ['a tag added before a closing quote', '“Run!” he said.', '“Run! [shouting]” he said.'],
    ['a tag added between words', 'He ran. Then he stopped.', TAGGED],
    ['a tag removed between words', TAGGED, 'He ran. Then he stopped.'],
    ['a tag beside two spaces, then cut', 'He was[emphatic]  very tired.', 'He was very tired.'],
  ])('does not refuse a tag-only difference: %s', async (_what, rendered, current) => {
    await expect(exportAfter(rendered, current)).resolves.toHaveLength(1);
  });

  it.each([
    ['inside a tagged quote', QUOTED, '“[excited] Hide!” he said.'],
    ['where the tag was also removed', QUOTED, '“Hide!” he said.'],
    ['where a tag was also added', '“Run!” he said.', '“[excited] Hide!” he said.'],
    ['joining two words', 'He was very tired.', 'He wasvery tired.'],
    ['in bracketed text that is not a tag', BRACKETED, 'The note read [sigh] in the margin.'],
  ])('refuses words changed %s', async (_what, rendered, current) => {
    await expect(exportAfter(rendered, current)).rejects.toThrow(/no longer matches/);
  });
});

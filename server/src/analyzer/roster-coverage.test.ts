/* Stage-1 roster coverage guard. Pins the detector that catches a speaker the
   per-chapter detection model dropped from a chapter's roster despite the prose
   tagging them (the 2026-06-05 The Drowning Bell ch19 "Lessom" bug — 10+ dialogue
   tags, never on the roster, every line dumped on the narrator). The prompt was
   also strengthened, but a prompt can't be unit-tested deterministically — this
   guard is the regression guarantee. */

import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  validateRosterCoverage,
  validateAttributionCoverage,
  runStage1WithRosterGuard,
  chapterDriftExceeded,
  toKebabId,
  DEFAULT_ROSTER_COVERAGE_THRESHOLDS,
  type MissingSpeaker,
} from './roster-coverage.js';

afterEach(() => {
  delete process.env.ROSTER_GUARD_IGNORE_NAMES;
  delete process.env.ROSTER_MIN_HITS_NO_QUOTE;
  delete process.env.ROSTER_QUOTE_PROXIMITY;
});

/* The shape of the canonical bug, abbreviated: Aldous (on the roster) talks to
   Lessom (NOT on the roster), whose replies are tagged but uncast. */
const LESSOM_BODY = [
  '"Because I have a proposition for the most talented mind I’ve ever met."',
  '"The most talented," Lessom repeated, tucking his dreadlocks behind his ears.',
  '"That is some heavy flattery," Lessom said slowly.',
  '"We aren’t," Aldous agreed.',
  '"And you trust them?" Lessom asked, turning to face him.',
].join(' ');

describe('validateRosterCoverage', () => {
  it('flags a tagged speaker absent from the roster (the Lessom/ch19 regression)', () => {
    const v = validateRosterCoverage(LESSOM_BODY, ['Aldous', 'Wren Sparrow']);
    expect(v.ok).toBe(false);
    const names = v.missingSpeakers.map((s) => s.name);
    expect(names).toContain('Lessom');
    const lessom = v.missingSpeakers.find((s) => s.name === 'Lessom')!;
    expect(lessom.id).toBe('lessom');
    expect(lessom.tagCount).toBeGreaterThanOrEqual(3);
  });

  it('does not flag a speaker already on the roster', () => {
    const v = validateRosterCoverage(LESSOM_BODY, ['Aldous', 'Lessom']);
    expect(v.ok).toBe(true);
    expect(v.missingSpeakers).toHaveLength(0);
  });

  it('matches by FIRST name — "Wren said" covers roster entry "Wren Sparrow"', () => {
    // Regression: tags use the first name but the roster stores the full name.
    // Indexing only the last token mis-flagged every main-cast member as missing
    // (caught by the live The Drowning Bell audit).
    const body = '"Wait," Wren said. "Now," Wren asked. "Fine," Hart agreed.';
    const v = validateRosterCoverage(body, ['Wren Sparrow', 'Hart Vale']);
    expect(v.ok).toBe(true);
  });

  it('matches by last token so a title-prefixed roster name covers a bare tag', () => {
    const body = '"Indeed," Casper said. "Indeed," Casper agreed.';
    const v = validateRosterCoverage(body, ['Mr. Casper']);
    expect(v.ok).toBe(true);
  });

  it('does not flag contractions like "I’ve" / "You’ve" before a verb', () => {
    const body = '"Hi," Wren said. I’ve agreed to this. You’ve repeated it twice.';
    const v = validateRosterCoverage(body, ['Wren']);
    expect(v.missingSpeakers.map((s) => s.name.toLowerCase())).not.toContain("i've");
    expect(v.missingSpeakers).toHaveLength(0);
  });

  it('ignores possessives — "Wren’s" resolves to the rostered "Wren"', () => {
    const body = "Wren's plan said everything. \"Hi,\" Wren said.";
    const v = validateRosterCoverage(body, ['Wren']);
    expect(v.ok).toBe(true);
  });

  it('does not flag pronoun openers like "She said" / "They agreed"', () => {
    const body = '"Hello," she said. "Fine," they agreed. "Now," He asked.';
    const v = validateRosterCoverage(body, ['Aldous']);
    expect(v.missingSpeakers).toHaveLength(0);
  });

  it('bounds false positives: a single non-quote-adjacent hit is dropped', () => {
    // "the Council agreed" with no nearby quote, appearing once → not flagged.
    const body = 'After a long debate that lasted hours, the Council agreed on a new policy for the realm.';
    const v = validateRosterCoverage(body, ['Aldous']);
    expect(v.missingSpeakers.map((s) => s.name)).not.toContain('Council');
  });

  it('flags a candidate that recurs (>= 2 tags) even without a quote nearby', () => {
    const body = 'Then Bram said the words. Later, Bram said them again, far from any dialogue.';
    const v = validateRosterCoverage(body, ['Aldous']);
    expect(v.missingSpeakers.map((s) => s.name)).toContain('Bram');
  });

  it('does not flag collective / group nouns ("Councillors agreed", "Coaches shouted")', () => {
    const body = '"Now," the Councillors agreed. "Move," the Coaches shouted. "Go," Pyrokinetics yelled.';
    const v = validateRosterCoverage(body, ['Aldous']);
    const flagged = v.missingSpeakers.map((s) => s.name.toLowerCase());
    expect(flagged).not.toContain('councillors');
    expect(flagged).not.toContain('coaches');
    expect(flagged).not.toContain('pyrokinetics');
  });

  it('does not flag disguise-alias tokens ("Marlow-as-Lady-Renna said")', () => {
    const body = '"Hello," Marlow-as-Lady-Renna said. "Indeed," Marlow-as-Lady-Renna agreed.';
    const v = validateRosterCoverage(body, ['Wren']);
    expect(v.missingSpeakers).toHaveLength(0);
  });

  it('resolves a bare disguise name via a hyphenated roster entry', () => {
    const body = '"Hello," Renna said. "Indeed," Renna agreed.';
    const v = validateRosterCoverage(body, ['Marlow-as-Lady-Renna']);
    expect(v.ok).toBe(true);
  });

  it('honors ROSTER_GUARD_IGNORE_NAMES', () => {
    process.env.ROSTER_GUARD_IGNORE_NAMES = 'lessom';
    const v = validateRosterCoverage(LESSOM_BODY, ['Aldous']);
    expect(v.missingSpeakers.map((s) => s.name)).not.toContain('Lessom');
  });

  it('flags a single-hit English speaker that is straight-double-quote adjacent', () => {
    const body = '"Fine," Lessom agreed.';
    const res = validateRosterCoverage(body, new Set<string>(['Mara']), DEFAULT_ROSTER_COVERAGE_THRESHOLDS, 'en');
    expect(res.missingSpeakers.map((s) => s.name)).toContain('Lessom');
  });
});

// Minimal character shape — the guard only requires { id, name } on C. (The
// production wiring's makeRecoveredCharacter returns a full CharacterOutput.)
const makeChar = (m: MissingSpeaker): { id: string; name: string } => ({
  id: m.id,
  name: m.name,
});

describe('runStage1WithRosterGuard', () => {
  it('retries once, then keeps the cleaner take', async () => {
    const calls = [
      { characters: [{ id: 'aldous', name: 'Aldous' }] }, // misses Lessom
      { characters: [{ id: 'aldous', name: 'Aldous' }, { id: 'lessom', name: 'Lessom' }] },
    ];
    let i = 0;
    const call = vi.fn(async () => calls[i++]);
    const res = await runStage1WithRosterGuard({
      body: LESSOM_BODY,
      rosterNamesFor: (r) => r.characters.map((c) => c.name),
      call,
      makeCharacter: makeChar,
      maxRetries: 1,
    });
    expect(call).toHaveBeenCalledTimes(2);
    expect(res.verdict.ok).toBe(true);
    expect(res.autoAdded).toHaveLength(0);
    expect(res.result.characters.map((c) => c.id)).toContain('lessom');
  });

  it('auto-adds the missing speaker when retries still miss', async () => {
    const call = vi.fn(async () => ({ characters: [{ id: 'aldous', name: 'Aldous' }] }));
    const onAutoAdd = vi.fn();
    const res = await runStage1WithRosterGuard({
      body: LESSOM_BODY,
      rosterNamesFor: (r) => r.characters.map((c) => c.name),
      call,
      makeCharacter: makeChar,
      maxRetries: 1,
      onAutoAdd,
    });
    expect(call).toHaveBeenCalledTimes(2); // 1 + 1 retry
    expect(res.autoAdded.map((m) => m.id)).toContain('lessom');
    const lessom = res.result.characters.find((c) => c.id === 'lessom')!;
    expect(lessom.name).toBe('Lessom');
    expect(onAutoAdd).toHaveBeenCalledOnce();
  });

  it('does not retry or add when coverage is already clean', async () => {
    const call = vi.fn(async () => ({
      characters: [{ id: 'aldous', name: 'Aldous' }, { id: 'lessom', name: 'Lessom' }],
    }));
    const res = await runStage1WithRosterGuard({
      body: LESSOM_BODY,
      rosterNamesFor: (r) => r.characters.map((c) => c.name),
      call,
      makeCharacter: makeChar,
      maxRetries: 1,
    });
    expect(call).toHaveBeenCalledTimes(1);
    expect(res.autoAdded).toHaveLength(0);
  });

  it('respects maxRetries=0 (no retry, straight to auto-add)', async () => {
    const call = vi.fn(async () => ({ characters: [{ id: 'aldous', name: 'Aldous' }] }));
    const res = await runStage1WithRosterGuard({
      body: LESSOM_BODY,
      rosterNamesFor: (r) => r.characters.map((c) => c.name),
      call,
      makeCharacter: makeChar,
      maxRetries: 0,
    });
    expect(call).toHaveBeenCalledTimes(1);
    expect(res.autoAdded.map((m) => m.id)).toContain('lessom');
  });
});

describe('chapterDriftExceeded', () => {
  it('catches an in-chapter demotion spike that the book-wide gate dilutes', () => {
    // 30 of 40 chapter sentences demoted → 75% in-chapter.
    expect(chapterDriftExceeded(30, 40)).toBe(true);
  });

  it('does not fire on a small sample', () => {
    expect(chapterDriftExceeded(10, 15)).toBe(false);
  });

  it('does not fire on a low rate', () => {
    expect(chapterDriftExceeded(2, 100)).toBe(false);
  });
});

describe('toKebabId', () => {
  it('kebab-cases names like the analyzer convention', () => {
    expect(toKebabId('Mr. Casper')).toBe('mr-casper');
    expect(toKebabId('Lessom')).toBe('lessom');
  });
});

describe('validateAttributionCoverage (#529 half-state)', () => {
  const roster = [
    { id: 'lessom', name: 'Lessom' },
    { id: 'aldous', name: 'Aldous' },
  ];

  it('flags a rostered, prose-tagged speaker with 0 attributed lines (Lessom/ch19 half-state)', () => {
    /* Lessom is in the roster but every line landed on narrator (interrupted
       re-analysis). Aldous is tagged once but has a line, so he's fine. */
    const sentences = [
      { characterId: 'narrator' },
      { characterId: 'narrator' },
      { characterId: 'aldous' },
      { characterId: 'narrator' },
    ];
    const v = validateAttributionCoverage(LESSOM_BODY, roster, sentences);
    expect(v.ok).toBe(false);
    expect(v.halfStateSpeakers.map((s) => s.id)).toContain('lessom');
    expect(v.halfStateSpeakers.map((s) => s.id)).not.toContain('aldous');
    const lessom = v.halfStateSpeakers.find((s) => s.id === 'lessom')!;
    expect(lessom.attributedLines).toBe(0);
    expect(lessom.narratorLines).toBe(3);
    expect(lessom.tagCount).toBeGreaterThanOrEqual(2);
  });

  it('does NOT flag rostered speakers who already have attributed lines', () => {
    /* Both tagged speakers (Lessom + Aldous) carry a line, so neither is a
       half-state — even though most of the chapter is narration. */
    const sentences = [
      { characterId: 'lessom' },
      { characterId: 'aldous' },
      { characterId: 'narrator' },
    ];
    const v = validateAttributionCoverage(LESSOM_BODY, roster, sentences);
    expect(v.ok).toBe(true);
    expect(v.halfStateSpeakers).toHaveLength(0);
  });

  it('never flags the narrator or an unknown-* bucket (minor speakers fold in as aliases)', () => {
    const body = '"Indeed," Castor said. "Quite," Castor agreed firmly.';
    const bucketRoster = [{ id: 'unknown-male', name: 'Unknown Male', aliases: ['Castor'] }];
    // Bucket has 0 lines in this chapter, yet must NOT flag (it's a bucket).
    const v = validateAttributionCoverage(body, bucketRoster, [{ characterId: 'narrator' }]);
    expect(v.ok).toBe(true);
  });

  it('respects the single-hit quote-adjacency bound (no false positive)', () => {
    const body =
      'Far from any dialogue, Lessom agreed with the assessment completely and utterly.';
    const v = validateAttributionCoverage(body, [{ id: 'lessom', name: 'Lessom' }], [
      { characterId: 'narrator' },
    ]);
    expect(v.ok).toBe(true); // one tag, no nearby quote → below the flag threshold
  });
});

describe('roster guard — localized detection (es/ru/fr/de) #1051', () => {
  it('flags a Spanish prose-tagged speaker missing from the roster (Berrin)', () => {
    const body = '—Está bien —dijo Berrin, mirando la campana.';
    const res = validateRosterCoverage(body, new Set<string>(['Mara']), DEFAULT_ROSTER_COVERAGE_THRESHOLDS, 'es');
    expect(res.ok).toBe(false);
    expect(res.missingSpeakers.map((s) => s.name)).toContain('Berrin');
  });
  it('flags a Russian prose-tagged speaker missing from the roster (Одуван)', () => {
    const body = '«Одну минуту», — сказал Одуван и улыбнулся.';
    const res = validateRosterCoverage(body, new Set<string>(['Мара']), DEFAULT_ROSTER_COVERAGE_THRESHOLDS, 'ru');
    expect(res.ok).toBe(false);
    expect(res.missingSpeakers.map((s) => s.name)).toContain('Одуван');
  });
  it('recovers the German SURNAME, not the title (Frau Schmidt → Schmidt)', () => {
    const body = '„Guten Tag", sagte Frau Schmidt zu ihrem Nachbarn.';
    const res = validateRosterCoverage(body, new Set<string>(['Mara']), DEFAULT_ROSTER_COVERAGE_THRESHOLDS, 'de');
    expect(res.missingSpeakers.map((s) => s.name)).toContain('Schmidt');
    expect(res.missingSpeakers.map((s) => s.name)).not.toContain('Frau');
  });
  it('does NOT flag a Spanish sentence-opener (stopword, finding J)', () => {
    const body = 'Entonces dijo que la noche sería larga. Entonces dijo otra cosa.';
    const res = validateRosterCoverage(body, new Set<string>(['Mara']), DEFAULT_ROSTER_COVERAGE_THRESHOLDS, 'es');
    expect(res.missingSpeakers.map((s) => s.name)).not.toContain('Entonces');
  });
  it('still gates an unmapped language (pt → no-op)', () => {
    const body = 'qualquer coisa';
    const res = validateRosterCoverage(body, new Set<string>(), DEFAULT_ROSTER_COVERAGE_THRESHOLDS, 'pt');
    expect(res.ok).toBe(true);
    expect(res.missingSpeakers).toEqual([]);
  });
  it('does NOT flag a Russian conjunction opener "как" (stopword, finding J, #2355)', () => {
    const body = 'Как сказал маг, в амулете оставался один заряд. Как сказала Ольга, двенадцать лет назад всё было иначе.';
    const res = validateRosterCoverage(body, new Set<string>(['Мара']), DEFAULT_ROSTER_COVERAGE_THRESHOLDS, 'ru');
    expect(res.missingSpeakers.map((s) => s.name)).not.toContain('Как');
  });
  it('still flags a genuine unrostered Russian speaker despite the "как" stopword (#2355 control)', () => {
    const body = 'Как сказал маг, в амулете оставался один заряд. «Слушай», — сказал Гесер мне в детстве.';
    const res = validateRosterCoverage(body, new Set<string>(['Мара']), DEFAULT_ROSTER_COVERAGE_THRESHOLDS, 'ru');
    expect(res.missingSpeakers.map((s) => s.name)).toContain('Гесер');
  });
  const RU_OBLIQUE_FORMS = [
    'его', 'ему', 'им', 'ими', 'их',
    'её', 'ее', 'ей', 'ею',
  ];
  it.each(RU_OBLIQUE_FORMS)('does NOT flag a Russian oblique pronoun "%s" before a speech verb (stopword, #4659)', (form: string) => {
    const w = form[0].toUpperCase() + form.slice(1);
    const body = `${w} сказал маг, и в амулете остался один заряд. ${w} сказала Ольга, что всё иначе.`;
    const res = validateRosterCoverage(body, new Set<string>(['Мара']), DEFAULT_ROSTER_COVERAGE_THRESHOLDS, 'ru');
    expect(res.missingSpeakers.map((s) => s.name)).not.toContain(w);
  });
  it('still flags a genuine unrostered Russian speaker despite the oblique-pronoun stopwords (#4659 control)', () => {
    const body = 'Ей сказал маг. «Слушай», — сказал Гесер мне в детстве.';
    const res = validateRosterCoverage(body, new Set<string>(['Мара']), DEFAULT_ROSTER_COVERAGE_THRESHOLDS, 'ru');
    expect(res.missingSpeakers.map((s) => s.name)).toContain('Гесер');
  });
  const RU_OBSERVED_ADVERBS = ['осторожно', 'честно', 'хорошо', 'неохотно', 'глухо'];
  it.each(RU_OBSERVED_ADVERBS)('does NOT flag a Russian adverb "%s" before a speech verb (stopword, #2369)', (adverb: string) => {
    const w = adverb[0].toUpperCase() + adverb.slice(1);
    const body = `${w} сказал маг, и в амулете остался один заряд. ${w} сказала Ольга, что всё иначе.`;
    const res = validateRosterCoverage(body, new Set<string>(['Мара']), DEFAULT_ROSTER_COVERAGE_THRESHOLDS, 'ru');
    expect(res.missingSpeakers.map((s) => s.name)).not.toContain(w);
  });
  it('still flags a genuine unrostered Russian speaker despite the adverb stopwords (#2369 control)', () => {
    const body = 'Осторожно сказал маг. «Слушай», — сказал Гесер мне в детстве.';
    const res = validateRosterCoverage(body, new Set<string>(['Мара']), DEFAULT_ROSTER_COVERAGE_THRESHOLDS, 'ru');
    expect(res.missingSpeakers.map((s) => s.name)).toContain('Гесер');
  });
  it('still flags a real -о-final name in name-verb order (table, not a suffix rule, #2369)', () => {
    const body = 'Бруно сказал, что всё иначе. Бруно спросил, где Ольга.';
    const res = validateRosterCoverage(body, new Set<string>(['Мара']), DEFAULT_ROSTER_COVERAGE_THRESHOLDS, 'ru');
    expect(res.missingSpeakers.map((s) => s.name)).toContain('Бруно');
  });
  it('flags a single-hit Russian speaker in line-opening hyphen dialogue (#4982)', () => {
    // Calibre-conversion shape: the line-opening `-` is the only dialogue
    // mark near the tag, so the single-hit adjacency gate needs it to count.
    const body = 'Мара помолчала весь вечер.\n- Не так уж это и просто, - сказал Бруно.';
    const res = validateRosterCoverage(body, new Set<string>(['Мара']), DEFAULT_ROSTER_COVERAGE_THRESHOLDS, 'ru');
    expect(res.missingSpeakers.map((s) => s.name)).toContain('Бруно');
  });
  it('flags a long-speech hyphen-dialogue speaker whatever the distance to the tag (#4982)', () => {
    // The line-opening `-` is 70+ chars before the tag, beyond the +/-60 window:
    // the line still opens with a hyphen, exactly like its em-dash spelling.
    const speech = '- Не так уж это и просто, как тебе кажется, и ты сам это прекрасно знаешь, - сказал Бруно.';
    const hyphen = validateRosterCoverage(`Мара помолчала весь вечер.\n${speech}`, new Set<string>(['Мара']), DEFAULT_ROSTER_COVERAGE_THRESHOLDS, 'ru');
    expect(hyphen.missingSpeakers.map((s) => s.name)).toContain('Бруно');
    const dash = validateRosterCoverage(`Мара помолчала весь вечер.\n${speech.replace(/^- /, '— ').replace(', - ', ', — ')}`, new Set<string>(['Мара']), DEFAULT_ROSTER_COVERAGE_THRESHOLDS, 'ru');
    expect(dash.missingSpeakers.map((s) => s.name)).toContain('Бруно');
  });
  it('flags a colon-introduced hyphen dialogue whose tag sits on its own line (#4982)', () => {
    // The tag line carries no hyphen; the dialogue opens the NEXT line. Only
    // the proximity-window scan reaches it, the own-line rule does not.
    const body = 'Мара помолчала весь вечер.\nБруно сказал:\n- Я не пойду.';
    const hyphen = validateRosterCoverage(body, new Set<string>(['Мара']), DEFAULT_ROSTER_COVERAGE_THRESHOLDS, 'ru');
    expect(hyphen.missingSpeakers.map((s) => s.name)).toEqual(['Бруно']);
    const dash = validateRosterCoverage(body.replace('- Я', '— Я'), new Set<string>(['Мара']), DEFAULT_ROSTER_COVERAGE_THRESHOLDS, 'ru');
    expect(dash.missingSpeakers.map((s) => s.name)).toEqual(['Бруно']);
  });
  it('keeps a collapsed paragraph whose only hyphen is mid-sentence suppressed (#4982)', () => {
    const body = 'Мара помолчала весь вечер.\nМара вздохнула и отвернулась к окну надолго. - Нет, - сказал Бруно.';
    const res = validateRosterCoverage(body, new Set<string>(['Мара']), DEFAULT_ROSTER_COVERAGE_THRESHOLDS, 'ru');
    expect(res.missingSpeakers.map((s) => s.name)).not.toContain('Бруно');
  });
  it('does NOT count an in-word or mid-sentence hyphen as quote-adjacent (#4982)', () => {
    // The same single-hit shape, but the only `-` sits inside a word
    // (северо-запад) or mid-sentence — neither is a dialogue mark, so the
    // single hit stays suppressed by the quote-adjacency gate.
    const inWord = 'Бруно сказал, что идти нужно на северо-запад, и путь длинен.';
    const res1 = validateRosterCoverage(inWord, new Set<string>(['Мара']), DEFAULT_ROSTER_COVERAGE_THRESHOLDS, 'ru');
    expect(res1.missingSpeakers.map((s) => s.name)).not.toContain('Бруно');
    const midSentence = 'Он помолчал - и Бруно сказал, что всё иначе.';
    const res2 = validateRosterCoverage(midSentence, new Set<string>(['Мара']), DEFAULT_ROSTER_COVERAGE_THRESHOLDS, 'ru');
    expect(res2.missingSpeakers.map((s) => s.name)).not.toContain('Бруно');
  });
  it('«Темный»/«Тёмный» are not stoplisted and stay flaggable as role speakers (#4982)', () => {
    // Owner decision 2026-12-04: like the safe tier's treatment of «Тёмный
    // маг» as a faction role (fold-minor-cast.test.ts:985-991), the dark-one
    // epithet can be a real speaker and must never join RU_STOPWORDS — if it
    // did, these tags would be suppressed and this test would go red.
    const body = '— Правило простое, — сказал Тёмный магу. — Запомни его, — сказал Темный.';
    const res = validateRosterCoverage(body, new Set<string>(['Мара']), DEFAULT_ROSTER_COVERAGE_THRESHOLDS, 'ru');
    expect(res.missingSpeakers.map((s) => s.name)).toContain('Тёмный');
    expect(res.missingSpeakers.map((s) => s.name)).toContain('Темный');
  });
});

describe('validateAttributionCoverage — localized half-state (es/ru) #1051', () => {
  it('flags a rostered Spanish speaker prose-tagged but with 0 attributed lines', () => {
    const body = '—Está bien —dijo Berrin, mirando la campana.';
    const roster = [{ id: 'berrin', name: 'Berrin' }];
    const chapterSentences = [{ characterId: 'narrator' }]; // Berrin's quote stranded on narrator
    const res = validateAttributionCoverage(body, roster, chapterSentences, DEFAULT_ROSTER_COVERAGE_THRESHOLDS, 'es');
    expect(res.ok).toBe(false);
    expect(res.halfStateSpeakers.map((s) => s.id)).toContain('berrin');
  });
  it('does not flag a rostered Spanish speaker who already has lines', () => {
    const body = '—Está bien —dijo Berrin.';
    const roster = [{ id: 'berrin', name: 'Berrin' }];
    const chapterSentences = [{ characterId: 'berrin' }]; // has a line → not a half-state
    const res = validateAttributionCoverage(body, roster, chapterSentences, DEFAULT_ROSTER_COVERAGE_THRESHOLDS, 'es');
    expect(res.halfStateSpeakers.map((s) => s.id)).not.toContain('berrin');
  });
  it('flags a rostered Russian speaker whose line opens with a hyphen, short or long speech (#4982)', () => {
    // Same decision (b) as validateRosterCoverage, through the attribution walk:
    // a tag whose own line opens with `-` is quote-adjacent at any distance.
    const roster = [{ id: 'bruno', name: 'Бруно' }];
    const stranded = [{ characterId: 'narrator' }];
    const short = 'Мара помолчала весь вечер.\n- Не так уж это и просто, - сказал Бруно.';
    const long = 'Мара помолчала весь вечер.\n- Не так уж это и просто, как тебе кажется, и ты сам это прекрасно знаешь, - сказал Бруно.';
    for (const body of [short, long]) {
      const res = validateAttributionCoverage(body, roster, stranded, DEFAULT_ROSTER_COVERAGE_THRESHOLDS, 'ru');
      expect(res.halfStateSpeakers.map((s) => s.id)).toContain('bruno');
    }
  });
  it('does not flag a rostered Russian speaker whose only hyphen is mid-sentence (#4982)', () => {
    const body = 'Мара помолчала весь вечер.\nМара вздохнула и отвернулась к окну надолго. - Нет, - сказал Бруно.';
    const res = validateAttributionCoverage(body, [{ id: 'bruno', name: 'Бруно' }], [{ characterId: 'narrator' }], DEFAULT_ROSTER_COVERAGE_THRESHOLDS, 'ru');
    expect(res.halfStateSpeakers.map((s) => s.id)).not.toContain('bruno');
  });
  it('still gates an unmapped language (pt → no-op)', () => {
    const res = validateAttributionCoverage('qualquer', [{ id: 'x', name: 'X' }], [], DEFAULT_ROSTER_COVERAGE_THRESHOLDS, 'pt');
    expect(res.ok).toBe(true);
  });
});

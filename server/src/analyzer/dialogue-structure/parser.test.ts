import { describe, expect, it } from 'vitest';
import { hasStem } from './verb-stems.js';
import { stripHtml } from '../../parsers/html-utils.js';
import { conventionsFor } from './lang/index.js';
import { buildNameIndex } from './name-matcher.js';
import { anchorSpansFromTags, parseChapterStructure, repairMisprintedClosers } from './parser.js';
import type { LanguageConventions, SpanEvidence } from './types.js';

const ru = conventionsFor('ru')!;
const idx = buildNameIndex([{ id: 'anton', name: 'Антон' }, { id: 'olga', name: 'Ольга' }], ru);
const spansOf = (paras: ReturnType<typeof parseChapterStructure>) => paras.flatMap((p) => p.spans);

describe('parser — ru dash-dialogue', () => {
  it('dash-dialogue: paragraph-leading dash opens speech; plain paragraph is narration', () => {
    const paras = parseChapterStructure('— Привет.\nОн вошёл в комнату.', idx);
    expect(paras[0].kind).toBe('dialogue');
    expect(paras[1].kind).toBe('narration');
  });
  it('dash-dialogue: ", — сказал Антон." closes speech, opens tag, anchors speaker', () => {
    const paras = parseChapterStructure('— Привет, — сказал Антон.', idx);
    const spans = spansOf(paras);
    expect(spans.map((s) => s.kind)).toEqual(['speech', 'tag']);
    expect(spans[0].speaker).toEqual({ characterId: 'anton', source: 'tag-name' });
  });
  it('dash-dialogue: ". — Речь" after a tag resumes speech with the SAME speaker (continuation)', () => {
    const paras = parseChapterStructure('— Привет, — сказал Антон. — Как дела?', idx);
    const spans = spansOf(paras);
    expect(spans.map((s) => s.kind)).toEqual(['speech', 'tag', 'speech']);
    expect(spans[2].speaker?.characterId).toBe('anton');
  });
  it('dash-dialogue: two dash-tag cycles for DIFFERENT speakers never cross-anchor (regression)', () => {
    const paras = parseChapterStructure('— A, — сказал Антон. — B, — сказала Ольга.', idx);
    const speech = spansOf(paras).filter((s) => s.kind === 'speech');
    expect(speech).toHaveLength(2);
    expect(speech[0].speaker).toEqual({ characterId: 'anton', source: 'tag-name' });
    expect(speech[1].speaker).toEqual({ characterId: 'olga', source: 'tag-name' });
  });
  it('dash-dialogue: multi-sentence speech stays ONE speech span (no dash on 2nd sentence)', () => {
    const paras = parseChapterStructure('— Привет. Давно не виделись.', idx);
    expect(spansOf(paras).map((s) => s.kind)).toEqual(['speech']);
  });
  it('dash-dialogue: interior punctuation dash does NOT toggle (X — это Y)', () => {
    const paras = parseChapterStructure('— Сумрак — это не место, а состояние.', idx);
    expect(spansOf(paras).map((s) => s.kind)).toEqual(['speech']);
  });
  it('dash-dialogue: candidate tag clause with NO verb match names nobody', () => {
    const paras = parseChapterStructure('— Привет, — Ольга насмешливо посмотрела в окно.', idx);
    const speech = spansOf(paras).filter((s) => s.kind === 'speech');
    expect(speech[0].speaker?.source ?? 'unanchored').toBe('unanchored');
  });
  it('dash-dialogue: beat verb also anchors ("— Да, — кивнула Ольга.")', () => {
    const paras = parseChapterStructure('— Да, — кивнула Ольга.', idx);
    expect(spansOf(paras)[0].speaker).toEqual({ characterId: 'olga', source: 'tag-name' });
  });
  it('dash-dialogue: a tag whose verb no list holds is cut, and names nobody (#6593)', () => {
    const paras = parseChapterStructure('— Привет, — тихо посмотрела Ольга в окно.', idx);
    const spans = spansOf(paras);
    expect(spans.map((s) => s.kind)).toEqual(['speech', 'tag']);
    expect(spans[0].speaker).toBeUndefined();
  });
  it('dash-dialogue: pronoun-only tag sets pendingPronoun, not speaker ("— Привет, — ответила она.")', () => {
    const paras = parseChapterStructure('— Привет, — ответила она.', idx);
    const speech = spansOf(paras).filter((s) => s.kind === 'speech');
    expect(speech[0].speaker).toBeUndefined();
    expect((speech[0] as SpanEvidence & { pendingPronoun?: string }).pendingPronoun).toBe('female');
  });
  it('dash-dialogue: a later pronoun-only tag\'s span is NOT clobbered by an earlier named tag\'s forward-fill (regression)', () => {
    const paras = parseChapterStructure('— A, — сказал Антон. — B, — сказала она.', idx);
    const speech = spansOf(paras).filter((s) => s.kind === 'speech');
    expect(speech).toHaveLength(2);
    expect(speech[0].speaker).toEqual({ characterId: 'anton', source: 'tag-name' });
    expect(speech[1].speaker).toBeUndefined();
    expect((speech[1] as SpanEvidence & { pendingPronoun?: string }).pendingPronoun).toBe('female');
  });
  it('dash-dialogue: &mdash; entity leakage treated as a dash', () => {
    const paras = parseChapterStructure('&mdash; Привет.', idx);
    expect(paras[0].kind).toBe('dialogue');
  });
  it('offsets are absolute into the body and spans tile the paragraph', () => {
    const body = 'Он вошёл.\n— Привет, — сказал Антон.';
    const paras = parseChapterStructure(body, idx);
    for (const p of paras) for (const s of p.spans) {
      expect(s.start).toBeGreaterThanOrEqual(p.start);
      expect(s.end).toBeLessThanOrEqual(p.end);
    }
    expect(body.slice(paras[1].spans[0].start, paras[1].spans[0].end)).toContain('Привет');
  });
});

describe('parser — quote conventions', () => {
  const enIdx = buildNameIndex([{ id: 'halloran', name: 'Halloran' }, { id: 'marcus', name: 'Marcus' }], conventionsFor('en')!);
  it('en quotes: "…," he said splits quote → speech, tail → tag, anchored by name', () => {
    const paras = parseChapterStructure('“Hard to starboard,” Halloran said.', enIdx);
    const spans = paras[0].spans;
    expect(spans.map((s) => s.kind)).toEqual(['speech', 'tag']);
    expect(spans[0].speaker).toEqual({ characterId: 'halloran', source: 'tag-name' });
  });
  it('en quotes: multi-turn paragraph yields one speech span PER quoted run', () => {
    const paras = parseChapterStructure('Marcus turned. “Get below,” he muttered. “Now.” The deck pitched.', enIdx);
    const speech = paras[0].spans.filter((s) => s.kind === 'speech');
    expect(speech.length).toBe(2);
  });
  it('ru guillemet (coalfall.ru shape): «…, — сказал X. — …» inside a narration paragraph anchors', () => {
    const ruIdx = buildNameIndex([{ id: 'mairin', name: 'Майрин' }], conventionsFor('ru')!);
    const paras = parseChapterStructure('«Осторожнее, — сказала Майрин. — Здесь скользко».', ruIdx);
    const speech = paras[0].spans.filter((s) => s.kind === 'speech');
    expect(speech.length).toBe(2);
    expect(speech.every((s) => s.speaker?.characterId === 'mairin')).toBe(true);
  });
  it('quote-free narration paragraph is never mislabeled as tag (regression — the zero-quote-run whole-paragraph fallback span must never reclassify to `tag`, even when it contains a verb/beat stem like "smiled")', () => {
    const paras = parseChapterStructure('She smiled and walked away.', enIdx);
    expect(paras[0].kind).toBe('narration');
    expect(paras[0].spans).toHaveLength(1);
    expect(paras[0].spans[0].kind).toBe('narration');
  });

  /* #1598 — German „…" collapse. Our translated demo books open with U+201E „
     but CLOSE with an ASCII " (U+0022), not the typographic U+201C “. Before the
     de.ts quotePairs fix, `„…"` never formed a quote run, so every reply parsed
     as narration and the cross-examiner demoted the whole chapter to the
     narrator (~3% non-narrator coverage vs ~50% for en/fr/ru). These pin the
     ASCII-closer pairing; en must not regress (U+201C stays an OPENER there). */
  const deIdx = buildNameIndex(
    [{ id: 'oduvan', name: 'Oduvan' }, { id: 'maerin', name: 'Maerin' }],
    conventionsFor('de')!,
  );
  it('de quotes: „…" with an ASCII closer forms a speech run, tail → tag, anchored by name (#1598)', () => {
    const paras = parseChapterStructure('„Lass es", sagte Meister Oduvan.', deIdx);
    const spans = paras[0].spans;
    expect(paras[0].kind).toBe('dialogue');
    expect(spans.map((s) => s.kind)).toEqual(['speech', 'tag']);
    expect(spans[0].speaker).toEqual({ characterId: 'oduvan', source: 'tag-name' });
  });
  it('de quotes: multi-turn „…" paragraph yields one speech span PER quoted run (#1598)', () => {
    const paras = parseChapterStructure('„Nein, Kind." Maerin lächelte nicht. „Ein echter."', deIdx);
    const speech = paras[0].spans.filter((s) => s.kind === 'speech');
    expect(speech.length).toBe(2);
  });
  it('de quotes: typographic „…" (U+201C closer) still pairs (correct-typography German)', () => {
    const paras = parseChapterStructure('„Es könnte ein Kunde sein.“', deIdx);
    expect(paras[0].kind).toBe('dialogue');
    expect(paras[0].spans.some((s) => s.kind === 'speech')).toBe(true);
  });
  it('de quotes: MIXED closers in one paragraph (typographic “ then ASCII ") stay two runs — a „ run ends at the NEAREST closer of ANY glyph, not a same-glyph closer past it (#1601)', () => {
    const line = '„Nein.“ Maerin schwieg. „Ein echter."';
    const paras = parseChapterStructure(line, deIdx);
    const speech = paras[0].spans.filter((s) => s.kind === 'speech');
    expect(speech.map((s) => line.slice(s.start, s.end))).toEqual(['Nein.', 'Ein echter.']);
    // the beat between the turns survives — never swallowed into the first run
    expect(paras[0].spans.some((s) => line.slice(s.start, s.end).includes('Maerin schwieg'))).toBe(true);
  });
  it('de quotes: a stray ASCII " (inch-mark) after a typographic „…“ run does NOT extend the run into narration (#1601)', () => {
    const line = '„Hallo.“ Er war 5" groß.';
    const paras = parseChapterStructure(line, deIdx);
    const speech = paras[0].spans.filter((s) => s.kind === 'speech');
    expect(speech.map((s) => line.slice(s.start, s.end))).toEqual(['Hallo.']);
    // the narration after the run (incl. the stray inch-mark) is NOT part of speech
    expect(speech[0] && line.slice(speech[0].start, speech[0].end)).not.toContain('Er war');
  });
  it('en quotes: U+201C stays an OPENER — a bare ASCII " does NOT close a “…” run (de fix must not leak into en)', () => {
    // “Hello" — U+201C open, ASCII close. en's pairs are “…”, "…", ‘…’; no
    // „…" pair exists, and U+201C never closes anything in en. The paragraph
    // must remain a single narration span (no phantom speech run).
    const paras = parseChapterStructure('“Hello, world.', enIdx);
    expect(paras[0].spans.filter((s) => s.kind === 'speech')).toHaveLength(0);
  });
});

describe('parser — ja quote conventions (CJK, fs-59 W3)', () => {
  const jaIdx = buildNameIndex([{ id: 'tanaka', name: '田中' }], conventionsFor('ja')!);
  it('ja quotes: 「気をつけて」と彼女は言った。 — quote run anchors as speech, "と…言った" reclassifies to tag, pronoun 彼女 sets pendingPronoun (speaker resolution is windows.ts\'s job, not the parser\'s — same contract as the ru pronoun-only-tag case above)', () => {
    const paras = parseChapterStructure('「気をつけて」と彼女は言った。', jaIdx);
    const spans = paras[0].spans;
    expect(spans.map((s) => s.kind)).toEqual(['speech', 'tag']);
    expect(spans[0].speaker).toBeUndefined();
    expect((spans[0] as SpanEvidence & { pendingPronoun?: string }).pendingPronoun).toBe('female');
  });

  // NOTE (independent-review, §2.1): 彼女 is a *pronoun* — it resolves via the
  // pronoun regex above and masks the fact that NAME-tag anchoring is broken
  // for CJK. findRosterName (name-matcher.ts) tokenizes on `[^\p{L}]+`, which
  // never splits contiguous CJK text with no inter-word spacing — the whole
  // "と田中は言った" reads as ONE token, never matching the roster's "田中"
  // stem. This case is the driver for Task 3.5 (CJK roster-name tag anchoring).
  it('ja quotes: roster NAME tag anchors 「わかった」と田中は言った。 → 田中', () => {
    const paras = parseChapterStructure('「わかった」と田中は言った。', jaIdx);
    const spans = paras[0].spans;
    expect(spans.map((s) => s.kind)).toEqual(['speech', 'tag']);
    expect(spans[0].speaker).toEqual({ characterId: 'tanaka', source: 'tag-name' });
  });
});

describe('anchorSpansFromTags — anchoring contract (Finding 3)', () => {
  it('a leading tag with no preceding speech never reaches forward past its own following-window to steal a later, legitimate tag\'s speech span (regression: the old lastSpeech-fallback tracker, removed in the anchorSpansFromTags extraction, would have let it)', () => {
    // Hand-built spans array (not derived from real text) so the shape is
    // pinned exactly: tagA has NO preceding speech AND nothing between it
    // and tagB (its following-window is empty), so under the current
    // backward-scan-only anchoring it can claim nothing. speechC sits right
    // after tagB and is tagB's own legitimate Phase-2 claim. The old
    // `?? lastSpeech` fallback (a single global "last speech pushed",
    // captured once after the whole span array was built) would have let
    // tagA reach forward across tagB and steal speechC for the wrong
    // speaker, since it never bounded the fallback to tagA's own window.
    const partA = 'Тут сказал Антон. ';
    const partB = 'Тут сказала Ольга. ';
    const partC = 'Привет, мир.';
    const line = partA + partB + partC;
    const tagA: SpanEvidence = { kind: 'tag', start: 0, end: partA.length };
    const tagB: SpanEvidence = { kind: 'tag', start: partA.length, end: partA.length + partB.length };
    const speechC: SpanEvidence = { kind: 'speech', start: partA.length + partB.length, end: line.length };
    const spans = [tagA, tagB, speechC];
    anchorSpansFromTags(spans, line, 0, idx);
    expect(speechC.speaker).toEqual({ characterId: 'olga', source: 'tag-name' });
  });
});

describe('A1 — weak tag strength (beat-only quote gaps)', () => {
  const enIdx = () =>
    buildNameIndex([{ id: 'anton', name: 'Anton' }], conventionsFor('en')!);

  const firstSpeaker = (paras: ReturnType<typeof parseChapterStructure>) =>
    paras.flatMap((p) => p.spans).find((s) => s.kind === 'speech' && s.speaker)?.speaker;

  it('a beat-only quote-gap tag is marked strength: weak', () => {
    const paras = parseChapterStructure('"Stop." Anton frowned.', enIdx());
    expect(firstSpeaker(paras)).toMatchObject({ characterId: 'anton', source: 'tag-name', strength: 'weak' });
  });

  it('a speech-verb quote tag stays strong (no strength field)', () => {
    const paras = parseChapterStructure('"Hi," Anton said.', enIdx());
    const sp = firstSpeaker(paras);
    expect(sp).toMatchObject({ characterId: 'anton', source: 'tag-name' });
    expect(sp?.strength).toBeUndefined();
  });

  it('a dash-interior beat tag stays strong (Russian кивнул path)', () => {
    const ruIdx = buildNameIndex([{ id: 'anton', name: 'Антон' }], conventionsFor('ru')!);
    const paras = parseChapterStructure('— Да, — кивнул Антон.', ruIdx);
    const sp = firstSpeaker(paras);
    expect(sp).toMatchObject({ characterId: 'anton', source: 'tag-name' });
    expect(sp?.strength).toBeUndefined();
  });
});

describe('applyTag — addressee/bystander gate (opt-in languages)', () => {
  const en = conventionsFor('en')!;
  const speech = (body: string, nameIdx: ReturnType<typeof buildNameIndex>) =>
    parseChapterStructure(body, nameIdx)[0].spans.find((s) => s.kind === 'speech');

  it('addressee name does not become a tag-name speaker (en)', () => {
    const idx = buildNameIndex(
      [
        { id: 'skulduggery', name: 'Skulduggery' },
        { id: 'valkyrie', name: 'Valkyrie' },
      ],
      en,
    );
    const sp = speech('“Fireball,” he said to Valkyrie.', idx);
    expect(sp?.speaker).toBeUndefined(); // not force-anchored to Valkyrie
    expect((sp as any)?.pendingPronoun).toBe('male'); // falls through to pronoun `he`
  });

  it('subject name still anchors strong (en)', () => {
    const idx = buildNameIndex([{ id: 'sanguine', name: 'Sanguine', aliases: ['Sanguine'] }], en);
    const sp = speech('“Curse you,” Sanguine said.', idx);
    expect(sp?.speaker).toEqual({ characterId: 'sanguine', source: 'tag-name' });
  });

  it('a pronoun between a name and the verb keeps the name from anchoring (#6679)', () => {
    const idx = buildNameIndex(
      [
        { id: 'rabbit', name: 'Rabbit' },
        { id: 'alice', name: 'Alice' },
      ],
      en,
    );
    const sp = speech('When the Rabbit came near her, she said, "If you please."', idx);
    expect(sp?.speaker).toBeUndefined();
    expect((sp as any)?.pendingPronoun).toBe('female');
  });

  it.each([
    'He turned to Alice, and she said, “Sit down.”',
    'I looked at Alice, and she said, “Sit down.”',
    'When he passed Alice, she said, “Sit down.”',
  ])('the pending pronoun is the one that stopped the name (#6679): %s', (body) => {
    const idx = buildNameIndex(
      [
        { id: 'alice', name: 'Alice' },
        { id: 'me', name: 'Watson', aliases: ['I'] },
      ],
      en,
    );
    const sp = speech(body, idx);
    expect(sp?.speaker).toBeUndefined();
    expect((sp as any)?.pendingPronoun).toBe('female');
  });

  it.each([
    '"Come in," he said. Alice opened the window.',
    '"Come in," he said. The rain went on. Later Alice opened the window.',
    '"Come in," he asked Alice.',
  ])('a pronoun right before the speech verb is the subject, names behind it or not (#6679): %s', (body) => {
    const sp = speech(body, buildNameIndex([{ id: 'alice', name: 'Alice' }], en));
    expect(sp?.speaker).toBeUndefined();
    expect((sp as any)?.pendingPronoun).toBe('male');
  });

  it.each([
    'He took Alice’s hand, and she said, “Sit down.”',
    'When he saw Alice’s face, she said, “Sit down.”',
    'He was at Alice’s side when she said, “Sit down.”',
    'When Alice saw he was late, she said, “Sit.”',
  ])('takes the pronoun nearest the verb, behind a possessive too (#6679): %s', (body) => {
    const sp = speech(body, buildNameIndex([{ id: 'alice', name: 'Alice' }], en));
    expect(sp?.speaker).toBeUndefined();
    expect((sp as any)?.pendingPronoun).toBe('female');
  });

  it.each([
    ['en', '"Come in." He smiled as Alice said nothing more. "Sit."'],
    ['de', '„Komm rein“, er sagt Alice.'],
  ])('keeps the name behind the verb elsewhere (%s): %s', (lang, body) => {
    const idx = buildNameIndex([{ id: 'alice', name: 'Alice' }], conventionsFor(lang)!);
    const speakers = spansOf(parseChapterStructure(body, idx))
      .filter((s) => s.kind === 'speech')
      .map((s) => s.speaker?.characterId);
    expect(speakers).toContain('alice');
  });

  it('opt-in gate: a convention lacking addresseePrepositions stays on the legacy findRosterName route (byte-identical for unsupported languages)', () => {
    const stub = { ...en, addresseePrepositions: undefined, tagClauseConjunctions: undefined };
    const idx = buildNameIndex(
      [
        { id: 'skulduggery', name: 'Skulduggery' },
        { id: 'valkyrie', name: 'Valkyrie' },
      ],
      stub,
    );
    const sp = speech('“Fireball,” he said to Valkyrie.', idx);
    expect(sp?.speaker).toEqual({ characterId: 'valkyrie', source: 'tag-name' });
  });
});

/* #2279 — the added quote pairs, on the STRUCTURE-ENGINE path.

   `narrator-default.test.ts`'s #2279 blocks exercise `isSpokenLine`, which is
   unreachable at default settings, and every one of its positive assertions is
   satisfied by the leading-opener check alone. `findQuoteRuns` is entirely
   CLOSER-driven, so these cases put each added pair in embedded position —
   opener mid-paragraph, closer required — which is the only shape that can
   catch a wrong closer glyph. Missing coverage here is what let #2288 through
   the first time. */
describe('parser — #2279 added quote pairs (closer-driven)', () => {
  const spoken = (body: string, lang: string) =>
    spansOf(parseChapterStructure(body, buildNameIndex([], conventionsFor(lang)!)))
      .filter((s) => s.kind === 'speech')
      .map((s) => body.slice(s.start, s.end));

  it('es: straight "…" forms a quote run in embedded position', () => {
    expect(spoken('Él dijo "Ven aquí" y se fue.', 'es')).toEqual(['Ven aquí']);
  });
  it('fr: straight "…" and curly “…” both form quote runs', () => {
    expect(spoken('Il a dit "Viens ici" et il est parti.', 'fr')).toEqual(['Viens ici']);
    expect(spoken('Il a dit “Viens ici” et il est parti.', 'fr')).toEqual(['Viens ici']);
  });
  it('ru: smart-single ‘…’ forms a quote run in embedded position', () => {
    expect(spoken('Он сказал ‘Иди сюда’ и ушёл.', 'ru')).toEqual(['Иди сюда']);
  });
  it('en: guillemets «…» form a quote run in embedded position', () => {
    expect(spoken('He said «come here» and left.', 'en')).toEqual(['come here']);
  });
  it('zh: straight "…" and nested ‘…’ both form quote runs', () => {
    expect(spoken('他说 "你好" 然后走了。', 'zh')).toEqual(['你好']);
    expect(spoken('他说 ‘你好’ 然后走了。', 'zh')).toEqual(['你好']);
  });
  it('ja/zh: curly “…” and straight "…" both form quote runs — the zh/ja asymmetry is closed', () => {
    expect(spoken('彼は “おはよう” と言った。', 'ja')).toEqual(['おはよう']);
    expect(spoken('彼は "おはよう" と言った。', 'ja')).toEqual(['おはよう']);
    expect(spoken('他说 “你好” 然后走了。', 'zh')).toEqual(['你好']); // same line, same answer now
  });
  // #2286 (2026-08-14 re-measure) — de's added pairs live in the SECONDARY
  // tier, unlike es/fr/ru/en/zh/ja above (all primary), because de.quotePairs
  // stays closed per de.ts's comment. One closer-driven case per candidate.
  it('de: straight "…" forms a quote run in embedded position', () => {
    expect(spoken('Sie sagte "Komm her" und ging.', 'de')).toEqual(['Komm her']);
  });
  it('de: curly “…” forms a quote run in embedded position', () => {
    expect(spoken('Sie sagte “Komm her” und ging.', 'de')).toEqual(['Komm her']);
  });
  it('de: Swiss «…» forms a quote run in embedded position', () => {
    expect(spoken('Sie sagte «Komm her» und ging.', 'de')).toEqual(['Komm her']);
  });

  /* Multi-run interaction, the hazard class this block exists for. A single
     quoted run per paragraph cannot see it — #1601 and #2288 are both about a
     run extending past the NEXT turn's opener — so every added pair gets a
     two-turn case with a quoted term between the turns. */
  it('es: two turns around a quoted term stay three separate runs', () => {
    const body = '"Hola", dijo. El cartel decía "Cerrado". "Adiós", dijo ella.';
    expect(spoken(body, 'es')).toEqual(['Hola', 'Cerrado', 'Adiós']);
  });
  it('fr: two turns around a quoted term stay three separate runs', () => {
    const body = '«Bonjour», dit-il. Le panneau disait “Fermé”. «Au revoir», dit-elle.';
    expect(spoken(body, 'fr')).toEqual(['Bonjour', 'Fermé', 'Au revoir']);
  });
  it('ru: two turns around a quoted term stay three separate runs', () => {
    const body = '«Привет», сказал он. Знак гласил ‘Закрыто’. «Пока», сказала она.';
    // #6028: the quoted sign is an embedded fragment in ru narration, so it is no longer
    // a run of its own; the two genuine turns still are.
    expect(spoken(body, 'ru')).toEqual(['Привет', 'Пока']);
  });
  it('zh: two turns around a quoted term stay three separate runs', () => {
    const body = '「你好」他说。牌子写着‘停’。「再见」她说。';
    expect(spoken(body, 'zh')).toEqual(['你好', '停', '再见']);
  });
  it('ja: two turns around a quoted term stay three separate runs', () => {
    const body = '「おはよう」彼は言った。看板には “Closed” とあった。「さようなら」彼女は言った。';
    expect(spoken(body, 'ja')).toEqual(['おはよう', 'Closed', 'さようなら']);
  });
  // The exact shape the old de.ts comment feared: a genuine two-turn German
  // paragraph (primary „…") with a quoted sign in the gap between them, using
  // the SECONDARY Swiss pair («…»). This works because there is exactly ONE
  // «…» in the paragraph — not because the reverse polarity (« opens/» closes
  // here, vs. »…« for primary) makes it safe in general. That same reverse
  // polarity is exactly what breaks a SECOND «…» turn in the same paragraph:
  // a `»` that closes one Swiss turn is also a valid PRIMARY opener (German's
  // `quotePairs` carries `['»','«']`), so it can seed a primary run that
  // swallows the attribution between two Swiss turns — see #2352, pinned
  // below as a known gap.
  // #2346: `dort: «Zu»` is the only shipped fixture with a colon before a
  // secondary candidate, so it is the one place the new colon rule and the
  // pre-existing `hasStem` test overlap. It was green before the rule and is
  // green after it — but for DIFFERENT reasons (no verb stem, then the colon),
  // which is a coincidence, not a guarantee. It cannot detect a regression in
  // either mechanism; the `#2346 defect B` describe below is what pins the rule.

  it('de: two genuine „…" turns survive a secondary-Swiss-quoted sign in the gap between them', () => {
    const body = '„Guten Tag", sagte er. Das Schild dort: «Zu». „Und du?", fragte sie.';
    expect(spoken(body, 'de')).toEqual(['Guten Tag', 'Zu', 'Und du?']);
  });
  // #2352 — KNOWN GAP, not desired behaviour: TWO Swiss `«…»` turns in one
  // paragraph collide with German's PRIMARY `['»','«']` pair. The `»` that
  // closes turn 1 (as the secondary opener's closer) is also a valid PRIMARY
  // opener, so `findQuoteRuns` seeds a primary run there and extends it to
  // the next `«` — turn 2's opener — swallowing the attribution between them
  // and reading BOTH real turns as narration. Measured 2026-08-14 over the
  // 40-book German corpus: this collision BLOCKS the Swiss secondary entry
  // in 4,926 of 63,941 paragraphs (4,903 with two or more «) — the entry
  // works cleanly in only 16 of the 63,941 (see de.ts). #2352 is filed
  // to fix this — it needs a design pass (per-paragraph convention detection
  // or positional disambiguation, either of which touches PRIMARY-tier
  // behaviour) — so this test pins CURRENT (wrong) behaviour, derived from a
  // real run of this exact body, to keep a future change from silently
  // moving it.
  it('#2352: de — TWO Swiss «…» turns in one paragraph mis-read as narration (known gap, not desired)', () => {
    const body = '«Guten Morgen», sagte Anton. «Hast du gut geschlafen?»';
    const spans = spansOf(parseChapterStructure(body, buildNameIndex([], conventionsFor('de')!)));
    expect(spans.map((s) => ({ kind: s.kind, text: body.slice(s.start, s.end) }))).toEqual([
      { kind: 'narration', text: '«Guten Morgen' },
      { kind: 'speech', text: ', sagte Anton. ' },
      { kind: 'narration', text: 'Hast du gut geschlafen?»' },
    ]);
  });

  /* #2288 — the regressions this block exists to prevent, and the reason `de`
     gains nothing in the PRIMARY table (`quotePairs`) from #2279. `spoken`
     below always runs against the REAL shipped `de` table, so these three
     bodies double as a guard: if a future change ever moves one of the three
     candidates into `de.quotePairs`, German pairs `„` with three closers
     while any new PRIMARY opener carries one, so its run runs on past the
     next turn's opener and one of these redden. #2286 widened German's
     SECONDARY tier instead (`de.secondaryQuotePairs`, see de.ts's comment) —
     a different mechanism the gap-tier rule makes safe, covered by the
     "#2279 added quote pairs (closer-driven)" de cases above and by
     #2315's guard-with-real-secondaryQuotePairs block below. */
  it('#2288: de + [\'"\',\'"\'] — a turn pair around an ASCII-quoted sign keeps BOTH turns', () => {
    const body = '„Guten Tag", sagte er. Das Schild sagte "Zu". „Und du?", fragte sie.';
    expect(spoken(body, 'de')).toEqual(['Guten Tag', 'Und du?']);
  });
  it('#2288: de + curly — a `„…”` turn pair around a `“`-opened sign keeps BOTH turns', () => {
    const body = '„Guten Tag”, sagte er. Das Schild sagte “Zu". „Und du?”, fragte sie.';
    expect(spoken(body, 'de')).toEqual(['Guten Tag', 'Und du?']);
  });
  it('#2288: de + Swiss — a `„…“` / `»…«` turn pair around a `«`-opened sign keeps BOTH turns', () => {
    const body = '„Guten Tag“, sagte er. Das Schild sagte «Zu". »Und du?«, fragte sie.';
    expect(spoken(body, 'de')).toEqual(['Guten Tag', 'Und du?']);
  });
  it('#2288: `de` carries no opener beyond `„` and `»` — the exclusion IS the fix', () => {
    expect(new Set(conventionsFor('de')!.quotePairs.map(([o]) => o))).toEqual(new Set(['„', '»']));
  });
});

/* #2286 residual — the OWNER'S 2026-08-13 decision, recorded in
   docs/superpowers/specs/2026-08-13-gap-seeded-straddle-design.md: the gap
   tier's binding acceptance criterion is ZERO DESTROYED TURNS. LOST/MERGED/
   SPLIT are guaranteed, not measured, for any change confined to
   `secondaryQuotePairs`: `findQuoteRuns` seeds `out = [...primaryRuns]` and
   only ever appends (parser.ts:468-470's "cannot delete a primary run…by
   construction, not by measurement"), so the candidate set is always a
   superset of the baseline's. What the F1/F2/F3 sweeps + the 331-book corpus
   replay actually establish, by measurement, is the SIZE and DISTRIBUTION of
   the gain — the structural guarantee doesn't extend to it. A spurious
   narration-read-as-speech span is the ACCEPTED lesser harm: a primary-
   convention scan is a run detector, not a convention detector, so a
   secondary-tier quotation appearing in narration
   (a sign, a title, a scare quote) with NO primary run anywhere nearby still
   forms its own quote run and reads as spoken — nothing is destroyed, but
   the narration line is misclassified. These three pin CURRENT behaviour
   (not desired), one per representative language, so a future change to the
   tier or the scan cannot silently narrow OR widen this residual without a
   test going red either way. */
describe('parser — #2286 residual: accepted spurious spans under the gap tier (owner decision 2026-08-13)', () => {
  const spoken = (body: string, lang: string) =>
    spansOf(parseChapterStructure(body, buildNameIndex([], conventionsFor(lang)!)))
      .filter((s) => s.kind === 'speech')
      .map((s) => body.slice(s.start, s.end));

  it('es: a sign quoted with the secondary "…" pair, alone in narration, still reads as spoken', () => {
    expect(spoken('El cartel decía "Cerrado".', 'es')).toEqual(['Cerrado']);
  });
  it('en: a title quoted with the secondary «…» pair, alone in narration, still reads as spoken', () => {
    expect(spoken('He read «Faust» on the cover.', 'en')).toEqual(['Faust']);
  });
  it('ru: a sign quoted with the secondary ‘…’ pair, alone in narration, is an embedded fragment (#6028)', () => {
    // #6028 closes this residual for ru (and es/fr): one quoted word beside narration, no tag.
    expect(spoken('Знак гласил ‘Закрыто’.', 'ru')).toEqual([]);
  });
});

/* The #2315 guard `cutsATagClause` declines a secondary-tier quote-run when a
   primary-tier turn precedes it and the clause between them carries a
   speech/beat verb stem — preventing a secondary run from truncating an
   attribution tag. On `main`, `secondaryQuotePairs` is empty for every
   language, so this is the first change under which the guard is reachable
   from the real shipped tables. Without the guard, a secondary run would cut
   the tag at the quoted name, leaving the turn with its text but no speaker.
   Since #2427 the guard also returns EARLY, declining nothing, when a colon
   immediately precedes the candidate (whitespace stripped) — a leading tag
   introduces its turn rather than attributing one. The cases in this block all
   use trailing tags, so none of them exercise that path; the `#2346 defect B`
   describe does. */
describe('parser — #2315 guard `cutsATagClause` with real secondaryQuotePairs (#2286)', () => {
  const assertSpansOf = (body: string, lang: string, roster: Array<{ id: string; name: string }>) => {
    const conv = conventionsFor(lang)!;
    const idx = buildNameIndex(roster, conv);
    const paras = parseChapterStructure(body, idx);
    const spans = spansOf(paras);
    expect(spans.filter((s) => s.kind === 'speech')).toHaveLength(1);
    expect(spans.filter((s) => s.kind === 'tag')).toHaveLength(1);
    const speech = spans.find((s) => s.kind === 'speech')!;
    const tag = spans.find((s) => s.kind === 'tag')!;
    return {
      speechText: body.slice(speech.start, speech.end),
      tagText: body.slice(tag.start, tag.end),
    };
  };

  it('ru: secondary single-quotes do not cut the tag — Антон remains in the attribution', () => {
    const body = '«Привет», сказал ‘Антон’.';
    const { speechText, tagText } = assertSpansOf(body, 'ru', [{ id: 'anton', name: 'Антон' }]);
    expect(speechText).toBe('Привет');
    expect(tagText).toBe(', сказал ‘Антон’.');
  });

  it('es: secondary straight-quotes do not cut the tag — Antonio remains in the attribution', () => {
    const body = '«Hola», dijo "Antonio".';
    const { speechText, tagText } = assertSpansOf(body, 'es', [{ id: 'antonio', name: 'Antonio' }]);
    expect(speechText).toBe('Hola');
    expect(tagText).toBe(', dijo "Antonio".');
  });

  it('en: secondary guillemets do not cut the tag — Anton remains in the attribution', () => {
    const body = '"Hi," said «Anton».';
    const { speechText, tagText } = assertSpansOf(body, 'en', [{ id: 'anton', name: 'Anton' }]);
    expect(speechText).toBe('Hi,');
    expect(tagText).toBe(' said «Anton».');
  });
});
/* #2346 defect B (#2427) — the guard fires on a LEADING tag and deletes the turn
   it introduces. A colon immediately before the candidate means the verb
   INTRODUCES what follows (`sagte er …: «…»`, the Latin analogue of CJK's `：`);
   the guard's remaining tests all assume the verb ATTRIBUTES something already
   parsed.

   The body is the REAL paragraph from Gutenberg 63460, not a reduced shape.
   A reduction CAN pin the trailing-whitespace strip on its own (see the
   minimal case below), but not this paragraph's specific failure: the
   trigger here is the unrelated `»Tick-Tack ... Tick-Tack«` clock earlier in
   the same paragraph, which sets `precededByPrimaryRun` for a candidate it
   has nothing to do with. An over-reduction that drops that primary run
   passes for the wrong reason, which is why the full paragraph stays.

   This is a SEGMENTATION assertion, not an attribution one — the recovered turn
   has no speaker, and this suite is documented as blind to attribution. */
describe('parser — #2346 defect B: a colon-introduced turn is not eaten by the tag-clause guard', () => {
  const spoken = (body: string, lang: string) =>
    spansOf(parseChapterStructure(body, buildNameIndex([], conventionsFor(lang)!)))
      .filter((s) => s.kind === 'speech')
      .map((s) => body.slice(s.start, s.end));

  const DE_63460 =
    'Es war gruselig und dunkel auf der Stiege, aber dann zündete Ulebuhle sein Öllämpchen an, der Schlüssel ' +
    'drehte sich kreischend im Schloß, und knarrend öffnete sich die Turmtür, um uns einzulassen in den ' +
    'geheimnisvollen Raum. -- Da stand in der Mitte auf einer Säule ein großes Ding, wie eine Kanone, und so ' +
    'dick, daß die dünnsten von uns wohl hätten durch das Rohr hindurchkriechen können. Es blinkte daran von ' +
    'allerlei Schrauben und Griffen, von Stahl und Messing. Oben war ein großes Glas im Rohr, wohl wie ein ' +
    'Teller, und unten ein ganz winziges, durch das man hindurchschauen mußte. Und dann tickte da noch eine ' +
    'große Uhr in einem Glasgehäuse, mit einem langen Perpendikel, der mächtig vornehm und langsam hin und her ' +
    'schwang und unablässig ganz bedächtig sein »Tick-Tack ... Tick-Tack« sagte. -- Da waren auch noch allerlei ' +
    'Apparate in den Ecken und an den Wänden, und Bilder hingen da von Mond und Sternen, und dicke Bücher lagen ' +
    'in den Fächern. Aber wenn wir Ulebuhle nach all dem fragten, dann sagte er nur in seiner knurrigen ' +
    'Weise: «Schnickschnack und Finger davon! Das versteht ihr nicht!»';

  it('de: the colon-introduced turn survives as its own speech span (real paragraph)', () => {
    expect(spoken(DE_63460, 'de')).toEqual([
      'Tick-Tack ... Tick-Tack',
      'Schnickschnack und Finger davon! Das versteht ihr nicht!',
    ]);
  });

  it('de: a colon-introduced turn with NO whitespace before the quote also survives', () => {
    expect(spoken('„Guten Tag", sagte er. Dann sagte er:«Hallo».', 'de')).toEqual(['Guten Tag', 'Hallo']);
  });

  it('de: a minimal reduction pins the trailing-whitespace strip on its own', () => {
    expect(spoken('„Guten Tag", sagte er. Dann sagte er: «Hallo».', 'de')).toEqual(['Guten Tag', 'Hallo']);
  });

  /* The full-width `：` arm must use a SECONDARY zh pair. `“…”` is a zh PRIMARY
     pair, so `他说：“你好”。` never reaches the guard at all and already returns
     `['你好']` on shipped code — measured. A test written on that shape cannot
     fail, in either direction. `‘…’` is zh's secondary pair, and the leading
     `“早安”` supplies the primary run the guard requires before it will act. */
  it('zh: a full-width colon introduces the turn the same way', () => {
    expect(spoken('“早安”，他说。然后他说：‘你好’。', 'zh')).toEqual(['早安', '你好']);
  });

  it('zh: the same shape WITHOUT the colon is still declined', () => {
    expect(spoken('“早安”，他说。然后他说‘你好’。', 'zh')).toEqual(['早安']);
  });

  it('de: a TRAILING tag is still declined — the guard is not disabled generally', () => {
    expect(spoken('„Guten Tag", sagte «Ulebuhle». Und dann ging er.', 'de')).toEqual(['Guten Tag']);
  });
});

describe('parser — findQuoteRuns candidate scan (characterisation, #2288 Task 1)', () => {
  const enIdx = buildNameIndex([{ id: 'mary', name: 'Mary' }], conventionsFor('en')!);
  const deIdx = buildNameIndex([{ id: 'anna', name: 'Anna' }], conventionsFor('de')!);
  const zhIdx = buildNameIndex([{ id: 'li', name: '李' }], conventionsFor('zh')!);
  const speechOf = (body: string, idx: ReturnType<typeof buildNameIndex>) =>
    parseChapterStructure(body, idx)
      .flatMap((p) => p.spans)
      .filter((s) => s.kind === 'speech')
      .map((s) => body.slice(s.start, s.end));

  it('de: a `„` run ends at the NEAREST of its closers, per turn (#1601)', () => {
    expect(speechOf('„Hallo", rief sie. „Nein", sagte er.', deIdx)).toEqual(['Hallo', 'Nein']);
  });
  it('de: a differently-classed nested run stays inside its outer run', () => {
    expect(speechOf('„Er sagte »hallo« zu mir“, berichtete sie.', deIdx)).toEqual([
      'Er sagte »hallo« zu mir',
    ]);
  });
  it('en: nesting resolves to the OUTER run', () => {
    expect(speechOf('“He said ‘hi’ to me,” she reported.', enIdx)).toEqual(['He said ‘hi’ to me,']);
  });
  it('en: a same-glyph pair still pairs', () => {
    expect(speechOf('He said "nothing at all" and left.', enIdx)).toEqual(['nothing at all']);
  });
  it('zh: nesting resolves to the OUTER run', () => {
    expect(speechOf('“他说‘你好’然后走了”', zhIdx)).toEqual(['他说‘你好’然后走了']);
  });
});

describe('parser — #2288 an apostrophe is not a closing quote (en)', () => {
  const idx = buildNameIndex([{ id: 'mary', name: 'Mary' }], conventionsFor('en')!);
  const speechOf = (body: string) =>
    parseChapterStructure(body, idx)
      .flatMap((p) => p.spans)
      .filter((s) => s.kind === 'speech')
      .map((s) => body.slice(s.start, s.end));

  // (1) a cased letter on BOTH sides — the contraction and the name
  it('a contraction does not end a single-quoted turn', () => {
    expect(speechOf('‘I don’t know,’ she said.')).toEqual(['I don’t know,']);
  });
  it('two single-quoted turns each survive their contraction', () => {
    expect(speechOf('‘We can’t go back,’ said Mary. ‘It isn’t safe.’')).toEqual([
      'We can’t go back,',
      'It isn’t safe.',
    ]);
  });
  it('an apostrophe inside a name does not end the turn', () => {
    expect(speechOf('‘Ask O’Brien,’ she said.')).toEqual(['Ask O’Brien,']);
  });

  // (1b) same shape as above, but NFD-decomposed: the base letter before the
  // apostrophe and its combining mark are separate code points, so `\p{L}`
  // alone (pre-round-2) misses the mark and reads "not a letter" — the
  // original #2288 bug, unfixed, for any manuscript that arrives decomposed
  // (this path has no NFC-normalisation guarantee). Built with `.normalize`
  // rather than typed pre-composed so an editor can't silently re-compose it.
  it('a contraction survives even when the manuscript is NFD-decomposed (combining marks)', () => {
    const body = '‘I saw André’s car,’ she said.'.normalize('NFD');
    expect(speechOf(body)).toEqual(['I saw André’s car,'.normalize('NFD')]);
  });

  // (2) whitespace-then-letter — elision that OPENS a word
  it('a leading-elision apostrophe does not end the turn', () => {
    expect(speechOf('‘Give ’em back,’ she said, ‘’cause they’re mine.’')).toEqual([
      'Give ’em back,',
      '’cause they’re mine.',
    ]);
  });

  // (3) opener-then-letter — turn-initial elision, which would otherwise
  //     close on an EMPTY interior and produce no speech span at all
  it('a turn-initial elision does not destroy the turn', () => {
    expect(speechOf('‘’Tis nothing,’ he said.')).toEqual(['’Tis nothing,']);
  });

  // controls — each input has exactly one closer-glyph occurrence per
  // opener, so the never-delete fallback restores that same closer even if
  // isRealCloser were mutated to reject unconditionally: these two tests
  // pass either way and do NOT discriminate accept from reject. What they
  // DO guard: a broken opener set, a broken sort/cursor loop, or the wrong
  // glyphs entering APOSTROPHE_SHAPED. The five tests above are the ones
  // that actually distinguish "closer accepted" from "closer rejected".
  it('CONTROL: single-quoted turns with no apostrophe are unchanged', () => {
    expect(speechOf('‘Hello,’ he said. ‘Goodbye,’ she said.')).toEqual(['Hello,', 'Goodbye,']);
  });
  it('CONTROL: a double-quoted turn containing a contraction is unchanged', () => {
    expect(speechOf('“I don’t know,” she said.')).toEqual(['I don’t know,']);
  });
});

describe('parser — #2288 a rule may move a run boundary, never delete a run', () => {
  const idx = buildNameIndex([{ id: 'mary', name: 'Mary' }], conventionsFor('en')!);
  const speechOf = (body: string) =>
    parseChapterStructure(body, idx)
      .flatMap((p) => p.spans)
      .filter((s) => s.kind === 'speech')
      .map((s) => body.slice(s.start, s.end));

  // All three bodies below are REAL corpus paragraphs from
  // se/anne-parrish_the-perennial-bachelor.epub. Each is an inner quotation
  // whose ONLY `’` is a contraction, so every closer is rejected and the run
  // vanishes unless the fallback restores it. Verified: each returns [] under
  // the Step 3 mutation.
  it('a quotation whose only closer is a contraction keeps its (truncated) turn', () => {
    expect(speechOf('“ ‘Shoo fly! Don’t bother me!')).toEqual(['Shoo fly! Don']);
  });

  it('the same, for a possessive', () => {
    expect(speechOf('“ ‘Ping Wing, the Pieman’s son,')).toEqual(['Ping Wing, the Pieman']);
  });

  it('the same, for a dialect elision', () => {
    expect(speechOf('“ ‘The strife is o’er, the battle done;')).toEqual(['The strife is o']);
  });

  it('a turn whose only closer is an apostrophe is truncated, never dropped', () => {
    // `’` in O’Brien is the sole `’`; the fallback restores it as the closer.
    // Without the fallback the outer run vanishes and the NESTED “hi” is
    // promoted to a top-level turn — a silent, wrong speaker change.
    expect(speechOf('‘He said “hi” to O’Brien.')).toEqual(['He said “hi” to O']);
  });

  it('the same, for a leading-elision-only paragraph', () => {
    expect(speechOf('‘He said “hi” ’cause he was late.')).toEqual(['He said “hi” ']);
  });

  // Each body's every `’` is a contraction/possessive/dialect-elision — no
  // later `’` sits after punctuation — so each individually goes to `[]`
  // under the Step 3 mutation. Asserted as exact arrays, not lengths: a
  // length check alone would still pass on a wrongly-promoted nested run
  // (same speaker-changed silently, same run count) — see the two tests
  // above, which is exactly why that shape is asserted there instead.
  // Two similarly-shaped candidates were tried and rejected here: `‘’Twas
  // raining hard…` and `‘’Cause nobody asked…`. Both have their sole `’`
  // immediately after the opener, so the run interior is empty and the
  // span-builder drops it — they return `[]` with AND without the Step 3
  // fallback, discriminating nothing between the two.
  it.each([
    ['‘She wouldn’t say why.', ['She wouldn']],
    ['‘That is Sam’s coat.', ['That is Sam']],
    ['‘We shall ne’er surrender.', ['We shall ne']],
    ['‘Don’t you dare say it.', ['Don']],
    ['‘It wasn’t my fault, he claimed.', ['It wasn']],
  ] as const)('a paragraph whose only closer is rejected keeps its truncated turn: %s', (body, expected) => {
    expect(speechOf(body)).toEqual(expected);
  });
});

describe('parser — #2288 known limits (asserted at CURRENT behaviour, not desired)', () => {
  const idx = buildNameIndex([{ id: 'mary', name: 'Mary' }], conventionsFor('en')!);
  const speechOf = (body: string) =>
    parseChapterStructure(body, idx)
      .flatMap((p) => p.spans)
      .filter((s) => s.kind === 'speech')
      .map((s) => body.slice(s.start, s.end));

  it('NOT FIXED: a possessive-plural apostrophe still ends the turn early', () => {
    // `boys’` has a letter before and a SPACE after, so none of the three
    // shapes in isRealCloser fires. Locally indistinguishable from a real
    // closer. Desired output is ['It was the boys’ fault,']; flip this test
    // when that is fixed.
    expect(speechOf('‘It was the boys’ fault,’ she said.')).toEqual(['It was the boys']);
  });

  it('NOT FIXED: German »…« emphasis glued to a word still forms a run', () => {
    // `»` immediately followed by `Frühstücks` and closed by `«` glued to
    // `schiff` reads as one quote run around the emphasised compound.
    // Desired output is [] (no speech span at all — this is emphasis, not
    // dialogue); flip this test when that is fixed.
    const deIdx = buildNameIndex([{ id: 'anna', name: 'Anna' }], conventionsFor('de')!);
    const body = 'Woher aber der Name »Frühstücks«schiff?';
    const speech = parseChapterStructure(body, deIdx)
      .flatMap((p) => p.spans)
      .filter((s) => s.kind === 'speech')
      .map((s) => body.slice(s.start, s.end));
    expect(speech).toEqual(['Frühstücks']);
  });

  it('NOT FIXED: same-glyph nesting splits into two truncated fragments, not one long turn', () => {
    // The inner `‘dare’` is a second occurrence of the SAME opener/closer
    // glyphs as the outer run, so the rejected-closer resumed-skip bound
    // (#2288 Critical: a rejected closer's resumed skip stops at the next
    // opener of any class) treats the second `‘` as the boundary of the
    // outer run's search. The
    // outer run's only closer candidate before that boundary is the rejected
    // `Don’t` apostrophe, so NEVER-DELETE falls back to it, truncating to
    // "Don". The second `‘` then starts its OWN run, whose first closer
    // (`dare’` — letter before, space after, no isRealCloser clause fires)
    // is accepted immediately, yielding "dare" as a separate turn. The scan
    // is single-glyph and non-stacking, so it cannot disambiguate an inner
    // same-glyph pair from the outer one regardless of the rule — no turn is
    // destroyed, but "leave," is lost from both fragments. Desired output is
    // ['Don’t you ‘dare’ leave,']; flip this test if same-glyph nesting is
    // ever disambiguated (would need a stacking scan, out of scope for #2288).
    expect(speechOf('‘Don’t you ‘dare’ leave,’ she said.')).toEqual(['Don', 'dare']);
  });

  it('NOT FIXED (under-repair, not regression): a dash-preceded elision apostrophe still ends the turn early', () => {
    // Real corpus paragraph, `se/joseph-conrad_chance.epub`, hand-adjudicated
    // as the bound's nearest miss. `’pon`'s apostrophe is preceded by an em
    // dash, which is neither a cased letter (clause 1) nor whitespace/bracket
    // (clause 2), so `isRealCloser` accepts it as a genuine closer and the
    // scan stops there — one apostrophe short of the turn's real end.
    //
    // This is an UNDER-repair, not a regression: `main` truncates this
    // paragraph to ['It'], this rule gives ['It’s like being in jail—'] —
    // strictly longer, still entirely speech, never narration, never a lost
    // turn. Desired output is ['It’s like being in jail—’pon my word. I
    // suppose that man is out there waiting for you. Head jailer! Ough!'];
    // flip this test when that is fixed.
    //
    // A widened elision clause (treating a dash before the apostrophe the
    // same as whitespace) was implemented and measured against this exact
    // shape: corpus-identical apart from repairing this one paragraph, but a
    // synthetic interrupted-turn probe reproduces the same
    // narration-swallowing over-run through a dash-preceded glued closer, and
    // well-typeset public-domain prose systematically lacks the
    // missing-space-after-closer defect that would exercise the new
    // rejection branch — so a corpus zero cannot clear it. Rejected.
    expect(
      speechOf(
        '‘It’s like being in jail—’pon my word. I suppose that man is out there waiting for you. Head jailer! Ough!’',
      ),
    ).toEqual(['It’s like being in jail—']);
  });

  it('NOT FIXED: an inch mark between the elided contraction and the closer still caps the scan', () => {
    // Neither anchor (an interior-start-anchored bound or the shipped
    // at-rejection-anchored bound) fixes this: `nearestOpenerAtOrAfter`
    // (parser.ts) computes the bound from the raw opener set —
    // `conventionsFor('en').quotePairs`'s openers — with no validity check of
    // its own, and `en`'s table carries `"` as an opener (it pairs with
    // itself), so the `"` in `6"` caps the search exactly like a real opener
    // would, regardless of where the bound is anchored. Desired output is
    // ["It’s 6" long,"]; flip this test when that is fixed. A unit-mark
    // opener rule (rejecting `"`/`'`/`’` as an opener when digit-preceded)
    // was measured and rejected earlier in this design: 0 repairs, 4 losses.
    expect(speechOf('‘It’s 6" long,’ he said.')).toEqual(['It']);
  });
});

describe('parser — #2288 round 2: a rejected closer\'s skip is bounded to the next opener (Critical)', () => {
  const idx = buildNameIndex([{ id: 'mary', name: 'Mary' }, { id: 'tom', name: 'Tom' }], conventionsFor('en')!);
  const speechOf = (body: string) =>
    parseChapterStructure(body, idx)
      .flatMap((p) => p.spans)
      .filter((s) => s.kind === 'speech')
      .map((s) => body.slice(s.start, s.end));

  // Both bodies are the known-bug inputs from the #2288 review. Without a
  // bound, a rejected apostrophe-shaped closer's search for a later
  // occurrence of the same glyph wanders past intervening turns with no stop
  // condition — landing on a plausible-looking closer several turns away and
  // destroying everything in between. Expected arrays below are MEASURED
  // (`parseChapterStructure` run against these exact bodies), not predicted:
  // they are what `main` produces today, which the bound must reproduce.
  it('a stray apostrophe between turns does not swallow the turns that follow', () => {
    const body =
      'Tom said the ‘phone wasn’t working. “I agree,” said Mary. It was the boys’ fault.';
    // Without the bound: ["phone wasn’t working. “I agree,” said Mary. It was the boys"]
    // — Mary's whole turn destroyed, walking past “I agree,” to accept the
    // later "boys’" apostrophe as if it closed the ‘phone run.
    expect(speechOf(body)).toEqual(['phone wasn', 'I agree,']);
  });

  it('a rejected closer immediately after an opener does not reach past the next turn', () => {
    const body = '‘Yes’said Tom. “No,” said Mary. ‘Maybe,’ said Tom.';
    // Without the bound the ‘Yes’said run's rejected "Yes’said" apostrophe
    // would skip all the way to the later "Maybe,’" closer, merging three
    // turns (and two speakers) into one.
    expect(speechOf(body)).toEqual(['Yes', 'No,', 'Maybe,']);
  });
});

describe('parser — #2288 round 3: the bound is anchored at the rejection, not the interior start', () => {
  const idx = buildNameIndex([{ id: 'mary', name: 'Mary' }, { id: 'tom', name: 'Tom' }], conventionsFor('en')!);
  const speechOf = (body: string) =>
    parseChapterStructure(body, idx)
      .flatMap((p) => p.spans)
      .filter((s) => s.kind === 'speech')
      .map((s) => body.slice(s.start, s.end));

  // Expected arrays below are MEASURED (`parseChapterStructure` run against
  // these exact bodies), not predicted.
  it('the standard British shape — a single-quoted turn nesting a double-quoted one — is now repaired', () => {
    const body = '‘He said “yes,” but I don’t believe him,’ she said.';
    // Anchoring at the opening quote's INTERIOR START (the round-2 bound)
    // caps the search at the nested “ — which belongs to THIS turn, not a
    // following one — leaving this identical to `main`: ["He said “yes,”
    // but I don"]. Anchoring at the REJECTED closer's own index instead lets
    // the search pass that nested opener, because nothing after it is a
    // different turn's opener either.
    expect(speechOf(body)).toEqual(['He said “yes,” but I don’t believe him,']);
  });

  // Both bodies are round 2's known-bug fixtures, re-asserted here because
  // moving the anchor is exactly the kind of change that could silently
  // re-open them — see the round-2 describe block above for what the
  // un-bounded scan does to each.
  it('known-bug 1 stays identical under the new anchor', () => {
    const body =
      'Tom said the ‘phone wasn’t working. “I agree,” said Mary. It was the boys’ fault.';
    expect(speechOf(body)).toEqual(['phone wasn', 'I agree,']);
  });

  it('known-bug 2 stays identical under the new anchor', () => {
    const body = '‘Yes’said Tom. “No,” said Mary. ‘Maybe,’ said Tom.';
    expect(speechOf(body)).toEqual(['Yes', 'No,', 'Maybe,']);
  });

  it('nesting stays unharmed (no rejection occurs, so the anchor never comes into play)', () => {
    expect(speechOf('“He said ‘hi’ to me,” she reported.')).toEqual(['He said ‘hi’ to me,']);
  });
});

// Salvaged from blocked PR #2286 (source commit b5e7a365): only the cases that
// pass against the SHIPPED lang tables, with no table change of any kind. That
// PR widens several languages' quotePairs; those widened-table cases stay
// there and are NOT reproduced here. `de` was, at the time this block was
// salvaged, the one language #2286 concluded should gain nothing from any
// table widening — every candidate opener tried, added to PRIMARY, let a „
// run extend past the next turn's opener and swallow it, per #1601. That
// conclusion held only for `quotePairs` (primary); #2286's later re-measure
// (2026-08-14, see de.ts's comment) widened `de.secondaryQuotePairs` instead,
// a mechanism the gap tier makes safe. These three still pin the shipped
// table against the counter-examples that sank the PRIMARY widening attempt
// — de's `quotePairs` is unchanged, so they still hold.
describe('parser — #2288 de gains no PRIMARY opener from #2279 (counter-examples, PR #2286 salvage)', () => {
  const deIdx = buildNameIndex([{ id: 'anna', name: 'Anna' }], conventionsFor('de')!);
  const speechOf = (body: string) =>
    parseChapterStructure(body, deIdx)
      .flatMap((p) => p.spans)
      .filter((s) => s.kind === 'speech')
      .map((s) => body.slice(s.start, s.end));

  it('#2288: de + ASCII-quoted sign — a turn pair around it keeps BOTH turns', () => {
    const body = '„Guten Tag", sagte er. Das Schild sagte "Zu". „Und du?", fragte sie.';
    expect(speechOf(body)).toEqual(['Guten Tag', 'Und du?']);
  });
  it('#2288: de + curly-opened sign — a „…” turn pair around a “-opened sign keeps BOTH turns', () => {
    const body = '„Guten Tag”, sagte er. Das Schild sagte “Zu". „Und du?”, fragte sie.';
    expect(speechOf(body)).toEqual(['Guten Tag', 'Und du?']);
  });
  it('#2288: de + Swiss-opened sign — a „…“ / »…« turn pair around a «-opened sign keeps BOTH turns', () => {
    const body = '„Guten Tag“, sagte er. Das Schild sagte «Zu". »Und du?«, fragte sie.';
    expect(speechOf(body)).toEqual(['Guten Tag', 'Und du?']);
  });
  it('#2288: de carries no opener beyond „ and » — the exclusion IS the fix', () => {
    expect(new Set(conventionsFor('de')!.quotePairs.map(([o]) => o))).toEqual(new Set(['„', '»']));
  });
});

describe('parser — #2288 deep nesting stays one turn (design-alternative pin)', () => {
  // This is the shape that killed the rejected convention-election design
  // alternative during the #2288 design pass — it collapsed into four
  // fragments instead of one turn. The shipped design (an apostrophe is not a
  // closing quote, plus never-delete-a-run) cannot regress it, which is
  // exactly why it is worth pinning now, ahead of the next attempt at #2286.
  it('an outer double-quoted turn containing THREE inner single-quoted phrases stays one turn', () => {
    const idx = buildNameIndex([{ id: 'mary', name: 'Mary' }], conventionsFor('en')!);
    const body = '“He said ‘hi’ and ‘bye’ and ‘hi’ to me,” she reported.';
    const speech = parseChapterStructure(body, idx)
      .flatMap((p) => p.spans)
      .filter((s) => s.kind === 'speech')
      .map((s) => body.slice(s.start, s.end));
    expect(speech).toEqual(['He said ‘hi’ and ‘bye’ and ‘hi’ to me,']);
  });
});

describe('parser — #2288 round 4: crossGlyphBound guards a multi-closer opener (forward-cover for #2286)', () => {
  // No shipped table pairs an apostrophe-shaped closer alongside a SIBLING
  // closer for the same opener (see the `crossGlyphBound` comment above
  // `nearestOpenerAtOrAfter` in parser.ts — de's `„` is the only shipped
  // multi-closer opener, and none of its closers is apostrophe-shaped), so
  // this `quotePairs` table is SYNTHETIC, not any shipped convention. It
  // exists only to reach the OPENER-OCCURRENCE-WIDE bound this branch
  // guards, which #2286's table widening (pairing `‘`/`’` alongside another
  // closer on one opener) would otherwise make reachable with no test
  // covering it — the same forward-cover shape as the zh nesting
  // characterisation above; this is not coverage of any shipped table.
  it("a sibling closer's un-rejected first occurrence cannot skip past a rejected apostrophe-shaped closer's bound", () => {
    const synth = {
      ...conventionsFor('en')!,
      quotePairs: [['«', '’'], ['«', '»'], ['“', '”']] as [string, string][],
    };
    const idx = buildNameIndex([{ id: 'tom', name: 'Tom' }], synth);
    const body = '«He said don’t go. “Stop,” said Tom. Later» he left.';
    const speech = parseChapterStructure(body, idx)
      .flatMap((p) => p.spans)
      .filter((s) => s.kind === 'speech')
      .map((s) => body.slice(s.start, s.end));
    // Measured against `parseChapterStructure`, not predicted. Without
    // `crossGlyphBound`, `»`'s un-rejected first occurrence would win `end`
    // past "Stop,"'s turn entirely, merging all three sentences into one run
    // and destroying Tom's line and its speaker attribution.
    expect(speech).toEqual(['He said don', 'Stop,']);
  });
});

// #2289 — es/fr.dialogueOpen carried &mdash; but not &ndash;, so an EPUB
// toolchain that left the entity literal in the body text (stripHtml only
// decodes a small named-entity set, per ru.ts's precedent comment) opened no
// dialogue paragraph at all: `&ndash; Un momento` parsed as narration while
// `&mdash; Un momento` — the exact same dash, just the other entity — parsed
// as dialogue. Exercised against `parseChapterStructure` itself (not
// `isSpokenLine`), since `dialogueOpen` drives the paragraph split there
// directly and `isSpokenLine` alone would not prove the fix reaches it.
describe('parser — #2289 es/fr dialogueOpen carries &ndash; alongside &mdash;', () => {
  const esIdx = buildNameIndex([{ id: 'ana', name: 'Ana' }], conventionsFor('es')!);
  const frIdx = buildNameIndex([{ id: 'anne', name: 'Anne' }], conventionsFor('fr')!);

  it('#2289: es — &ndash; opens a dialogue paragraph (was narration)', () => {
    const paras = parseChapterStructure('&ndash; Un momento — dijo él.', esIdx);
    expect(paras[0].kind).toBe('dialogue');
  });
  it('#2289: fr — &ndash; opens a dialogue paragraph (was narration)', () => {
    const paras = parseChapterStructure('&ndash; Un instant — dit-il.', frIdx);
    expect(paras[0].kind).toBe('dialogue');
  });
  it('#2289: positive control — &mdash; still opens dialogue in es and fr', () => {
    const esParas = parseChapterStructure('&mdash; Un momento — dijo él.', esIdx);
    const frParas = parseChapterStructure('&mdash; Un instant — dit-il.', frIdx);
    expect(esParas[0].kind).toBe('dialogue');
    expect(frParas[0].kind).toBe('dialogue');
  });
  it('#2289: negative control — ordinary narration is not dialogue', () => {
    const paras = parseChapterStructure('Ana caminó por la calle.', esIdx);
    expect(paras[0].kind).toBe('narration');
  });
  it('#2289: negative control — an unrelated entity (&zzz;) does not open dialogue', () => {
    /* Guards against an over-broad fix such as a dialogueOpen pattern of the
       shape `^\s*(?:&\w+;|[-–—])\s*` (case/unicode flags), which would match
       any entity.

       #2310 swapped this fixture from `&hellip;` to `&zzz;`. `&hellip;` used to
       survive `stripHtml`, which is what made this control realistic body text;
       since #2310 the full named set decodes, so it no longer would. An
       UNKNOWN reference is left literal by `decodeHTMLStrict`, so `&zzz;` keeps
       the control realistic end-to-end rather than demoting it to a unit-level
       mutation guard. (`&nbsp;` was never a candidate — it was decoded even
       before #2310, which is the vacuous-fixture bug #2289 shipped and had to
       correct.) */
    const paras = parseChapterStructure('&zzz; Un momento — dijo él.', esIdx);
    expect(paras[0].kind).toBe('narration');
  });

  /* #2310 — once stripHtml decodes the entity, `dialogueOpen`'s entity branch
     stops firing on freshly-parsed text and the `[-–—]` character-class branch
     carries the load instead. Pin that the handover is real, so the shims can
     be retained as pure back-compat rather than silently doing the work. */
  it('#2310: the DECODED dash still opens dialogue in es and fr', () => {
    expect(parseChapterStructure(stripHtml('<p>&ndash; Un momento.</p>', 1), esIdx)[0].kind)
      .toBe('dialogue');
    expect(parseChapterStructure(stripHtml('<p>&mdash; Un instant.</p>', 1), frIdx)[0].kind)
      .toBe('dialogue');
  });
});

describe('parser — #2288 M2 Task 2: extracting the scan changes nothing', () => {
  const idx = buildNameIndex([{ id: 'mary', name: 'Mary' }], conventionsFor('en')!);
  const speechOf = (body: string) =>
    parseChapterStructure(body, idx)
      .flatMap((p) => p.spans)
      .filter((s) => s.kind === 'speech')
      .map((s) => body.slice(s.start, s.end));

  it('keeps every shape the shipped scan produces', () => {
    expect(speechOf('“He said ‘hi’ to me,” she reported.')).toEqual(['He said ‘hi’ to me,']);
    expect(speechOf('‘I don’t know,’ she said.')).toEqual(['I don’t know,']);
    expect(speechOf('“First turn,” he said. “Second turn,” she said.')).toEqual([
      'First turn,',
      'Second turn,',
    ]);
    expect(
      speechOf('Tom said the ‘phone wasn’t working. “I agree,” said Mary. It was the boys’ fault.'),
    ).toContain('I agree,');
  });
});

describe('parser — #2288 M2: a secondary pair fills gaps but never straddles a primary turn', () => {
  const ru = conventionsFor('ru')!;
  const tiered: LanguageConventions = { ...ru, secondaryQuotePairs: [['‘', '’']] };
  const flat: LanguageConventions = {
    ...ru, quotePairs: [...ru.quotePairs, ['‘', '’']], secondaryQuotePairs: [],
  };
  const speechOf = (body: string, conv: LanguageConventions) =>
    parseChapterStructure(body, buildNameIndex([], conv))
      .flatMap((p) => p.spans)
      .filter((s) => s.kind === 'speech')
      .map((s) => body.slice(s.start, s.end));

  const straddle = '«Привет», сказал он, глядя на ‘Фауста. «Пока», сказала она О’Брайену.';

  it('RED WITHOUT THE TIER: the pair as a PRIMARY destroys the second turn', () => {
    /* asserts the BUG, so the case below cannot pass vacuously */
    expect(speechOf(straddle, flat)).toEqual(['Привет', 'Фауста. «Пока», сказала она О']);
  });

  it('declared SECONDARY, both turns survive', () => {
    expect(speechOf(straddle, tiered)).toEqual(['Привет', 'Пока']);
  });

  it('a paragraph written WHOLLY in the secondary convention still parses', () => {
    expect(speechOf('‘Привет,’ сказал он. ‘Пока,’ сказала она.', tiered)).toEqual([
      'Привет,', 'Пока,',
    ]);
  });

  it('a secondary turn BESIDE a primary turn is kept — the gap tier’s whole point', () => {
    expect(speechOf('«Привет», сказал он. ‘Пока,’ сказала она.', tiered)).toEqual([
      'Привет', 'Пока,',
    ]);
  });

  it('#2286 — the shipped table now carries this exact pair in its secondary tier', () => {
    /* Before #2286 this pinned an EMPTY secondaryQuotePairs (`toEqual([])`) as
       proof the M2 field alone changed nothing. #2286 is the widening M2 was
       built to unblock, so the shipped table now equals `tiered` above —
       asserted structurally, not just behaviourally, so a future accidental
       reversion to an empty array reddens here even if some other case
       happens to still pass. */
    expect(ru.secondaryQuotePairs).toEqual([['‘', '’']]);
    expect(speechOf(straddle, ru)).toEqual(['Привет', 'Пока']);
  });

  it('a secondary candidate straddling an UNCLOSED primary opener is declined — isolates the straddle check from the overlap guard', () => {
    /* Unlike `straddle` above, the primary « here never closes (no » anywhere
       in the string), so scanQuoteRuns(pairs) produces NO primary run for it
       to overlap against — only the straddle check (not the disjointness
       guard `out.some(...)`) can catch this candidate. Disabling `straddles`
       accepts it and yields one wrong speech span instead of zero. */
    expect(speechOf('‘Он сказал «Привет и ушёл.’ Она молчала.', tiered)).toEqual([]);
  });
});

describe('parser — #2288 M2: invariants hold with a tier declared', () => {
  const enTier: LanguageConventions = {
    ...conventionsFor('en')!, secondaryQuotePairs: [['«', '»']],
  };
  const zhTier: LanguageConventions = {
    ...conventionsFor('zh')!, secondaryQuotePairs: [['‘', '’'], ['"', '"']],
  };
  const speechOf = (body: string, conv: LanguageConventions) =>
    parseChapterStructure(body, buildNameIndex([{ id: 'mary', name: 'Mary' }], conv))
      .flatMap((p) => p.spans)
      .filter((s) => s.kind === 'speech')
      .map((s) => body.slice(s.start, s.end));

  it('en: nesting resolves to the OUTER run (acceptance item 5)', () => {
    expect(speechOf('“He said ‘hi’ to me,” she reported.', enTier)).toEqual(['He said ‘hi’ to me,']);
  });
  it('zh: nesting resolves to the OUTER run (acceptance item 5)', () => {
    expect(speechOf('“他说‘你好’然后走了”', zhTier)).toEqual(['他说‘你好’然后走了']);
  });
  it('en: M1’s apostrophe repair survives', () => {
    expect(speechOf('‘I don’t know,’ she said.', enTier)).toEqual(['I don’t know,']);
  });
  it('en: M1’s rejection bound survives — Mary’s turn is not swallowed', () => {
    expect(
      speechOf('Tom said the ‘phone wasn’t working. “I agree,” said Mary. It was the boys’ fault.', enTier),
    ).toContain('I agree,');
  });
  it('en: the ticket’s « straddle counter-example keeps both turns', () => {
    expect(
      speechOf('“Hi,” he said, passing the «Faust poster. “Bye,” she said, near the «gallery».', enTier),
    ).toEqual(['Hi,', 'Bye,']);
  });
  it('de: #1601 nearest-closer split is untouched', () => {
    expect(speechOf('„Guten Tag“, sagte er. „Und du?", fragte sie.', conventionsFor('de')!)).toEqual([
      'Guten Tag', 'Und du?',
    ]);
  });
  it('runs stay disjoint under the tier', () => {
    const spans = parseChapterStructure(
      '«Привет», сказал он, глядя на ‘Фауста. «Пока», сказала она О’Брайену.',
      buildNameIndex([], { ...conventionsFor('ru')!, secondaryQuotePairs: [['‘', '’']] }),
    ).flatMap((p) => p.spans).sort((a, b) => a.start - b.start);
    for (let i = 1; i < spans.length; i++) expect(spans[i].start).toBeGreaterThanOrEqual(spans[i - 1].end);
  });
});

describe('parser — #2288 M2: a quoted TITLE in narration must not suppress dialogue', () => {
  /* THE case that disqualified the paragraph-scoped tier. A primary scan is an
     any-run detector, not a convention detector: under a paragraph verdict this
     paragraph lost BOTH turns, 21 of 21 such shapes across six languages.
     Guillemet and corner-bracket titles are routine in exactly the books
     typeset in the secondary convention. */
  const speechOf = (body: string, conv: LanguageConventions) =>
    parseChapterStructure(body, buildNameIndex([], conv))
      .flatMap((p) => p.spans)
      .filter((s) => s.kind === 'speech')
      .map((s) => body.slice(s.start, s.end));

  it('es: a «title» in narration leaves both "…" turns intact', () => {
    const es: LanguageConventions = { ...conventionsFor('es')!, secondaryQuotePairs: [['"', '"']] };
    // #6028: the title is an embedded fragment (one word in narration, no tag), so it is
    // no longer speech; what this test guards — both genuine turns survive — is unchanged.
    expect(speechOf('Leía «Fausto» en la portada. "Hola", dijo él. "Adiós", dijo ella.', es)).toEqual([
      'Hola', 'Adiós',
    ]);
  });
  it('ja: a 「title」 in narration leaves both “…” turns intact', () => {
    const ja: LanguageConventions = { ...conventionsFor('ja')!, secondaryQuotePairs: [['“', '”']] };
    expect(
      speechOf('彼は表紙の「ファウスト」を読んだ。“おはよう”と彼は言った。“さようなら”と彼女は言った。', ja),
    ).toEqual(['ファウスト', 'おはよう', 'さようなら']);
  });
});

describe('parser — #2288 M2: residuals accepted with rule B (design doc § Residuals)', () => {
  const speechOf = (body: string, conv: LanguageConventions) =>
    parseChapterStructure(body, buildNameIndex([], conv))
      .flatMap((p) => p.spans)
      .filter((s) => s.kind === 'speech')
      .map((s) => body.slice(s.start, s.end));

  it("residual 1: the straddle inside a language's own PRIMARY pairs is REPAIRED (#2315's own regression test; design doc M2 residual 1, INVERTED by the #2315 re-open bound)", () => {
    // M2 only added a tier BELOW primary; it never touched scanQuoteRuns or
    // the leftmost-accept loop, so this shape stayed merged under M2 alone.
    // #2315's re-open bound lives IN scanQuoteRuns: the unclosed « (no » after
    // "Hola") now ends the run at the re-open rather than swallowing turn 2's
    // own opening tag, so both turns come back clean. This inverts what this
    // test pinned before #2315 (a genuine two-run MERGE) — it now pins the
    // fix instead. Cross-referenced from #2315's own "the re-open bound"
    // describe block above (the 'es' worked example).
    const es = conventionsFor('es')!;
    const spoken = speechOf('«Hola, dijo él. «Adiós», dijo ella.', es);
    expect(spoken).toEqual(['Hola, dijo él. ', 'Adiós']);
  });

  it("residual 2: a spurious secondary run over VERB-BEARING narration is DECLINED by the #2315 tag-clause guard; both real turns stay intact (design doc M2 residual 2, REVISED by #2315 defect 2)", () => {
    // "Stop" sits in the gap between two real turns, framed by the secondary
    // «» pair, and contains no primary opener — the M2 gap tier alone would
    // accept it as a (spurious) third run, narration read as speech. But
    // "The sign said «Stop»." is a VERB-BEARING clause with no sentence break
    // before the candidate ("said" + no '.' before "«"), which is exactly the
    // shape the #2315 tag-clause guard cannot tell apart from a genuine tag
    // (design doc § "Defect 2 — the tag-cut cut", the 156-case residual: verb-
    // bearing narration the guard declines even though it names no speaker).
    // The guard has no roster to check "Stop" isn't a name, by design (design
    // doc's rejected-rules list: roster-aware admission fails on a bare-name
    // turn). What still matters — and is still true — is that BOTH real turns
    // ("Hi" and "Bye") survive untouched; only the spurious third run is gone.
    const enTier: LanguageConventions = { ...conventionsFor('en')!, secondaryQuotePairs: [['«', '»']] };
    const spans = speechOf('“Hi”, he said. The sign said «Stop». “Bye”, she said.', enTier);
    expect(spans).toEqual(['Hi', 'Bye']);
  });
});

describe('parser — #2315: the re-open bound', () => {
  const speechOf = (body: string, conv: LanguageConventions) =>
    parseChapterStructure(body, buildNameIndex([], conv))
      .flatMap((p) => p.spans)
      .filter((s) => s.kind === 'speech')
      .map((s) => body.slice(s.start, s.end));

  /* Case 1 — same-glyph re-open. `fr` has a single quote pair, so turn 2's
     opener is the same glyph as the stray. The per-opener scan resumes at the
     END of the accepted run, so turn 2 produces NO CANDIDATE AT ALL: no
     acceptance-order rule can reach this, which is why the fix is in the scan.
     Design § "Defect 1 — the mechanism", case 1. */
  it('fr: an unterminated « does not swallow the next turn', () => {
    expect(
      speechOf('«Bonjour», dit-il, regardant le «panneau de Faust. «Et toi», demanda-t-elle.', conventionsFor('fr')!),
    ).toEqual(['Bonjour', 'panneau de Faust. ', 'Et toi']);
  });
  // es: the design's worked example is pinned by "residual 1" in the M2
  // residuals describe block above — same input, same output, kept there
  // per the plan's explicit "do not delete" on that test (PR #2340 review
  // nit 3: this was a byte-for-byte duplicate of that assertion).
  /* The shape a real book produces when a CLOSING quote is typed as an OPENING
     one. `toEqual`, not `toContain`: a superset assertion cannot see a rule
     that ADDS a span, which is how an earlier candidate rule passed every
     anchor while inventing a spurious speech span. */
  it('en: a closing quote typed as an opening one keeps both turns', () => {
    expect(speechOf('“Hello“ he said. “Goodbye,” she said.', conventionsFor('en')!)).toEqual([
      'Hello', ' he said. ', 'Goodbye,',
    ]);
  });
  /* #6388 — behind punctuation the mark is read as the closing one, so no span for the tag. */
  it('en: behind punctuation such a mark closes the turn', () => {
    expect(speechOf('“Hello,“ he said. “Goodbye,” she said.', conventionsFor('en')!)).toEqual([
      'Hello,', 'Goodbye,',
    ]);
  });

  /* Case 3 — `ru`'s `“` closes turn 1 AND opens a pair, so the scan seeds a run
     there, that run is discarded for overlapping turn 1, and the cursor has by
     then passed turn 2's genuine `“`. Surfaced by the family instrument's own
     no-stray control, which exists to prove it does not cry wolf. */
  it('ru: turn 1’s own closing „…“ does not consume turn 2’s opener', () => {
    expect(speechOf('„Привет“, сказал он. “Пока”, сказала она.', conventionsFor('ru')!)).toEqual([
      'Привет', 'Пока',
    ]);
  });

  it('runs stay disjoint when a run is truncated at a re-open', () => {
    const body = '«Hola, dijo él. «Adiós», dijo ella.';
    const spans = parseChapterStructure(body, buildNameIndex([], conventionsFor('es')!))
      .flatMap((p) => p.spans)
      .sort((a, b) => a.start - b.start);
    for (let i = 1; i < spans.length; i++) expect(spans[i].start).toBeGreaterThanOrEqual(spans[i - 1].end);
  });

  it('a truncated run never produces an empty speech span', () => {
    /* `cut > interiorStart` guarantees this; the degenerate `««` input falls
       through to the shipped behaviour instead. */
    expect(speechOf('««Hola», dijo él.', conventionsFor('es')!).every((s) => s.length > 0)).toBe(true);
  });

  /* DEPTH 3 — the proviso's reason to exist. `main` already mis-parses these;
     the requirement is only that the fix does not make it worse by promoting a
     depth-3 quoted word to its own speech span, which the render then
     attributes and voices separately. Design § "Depth ≥ 3". */
  it.each([
    ['en', '“He told me, ‘She said “no” to him,’ and walked off,” Mary explained.', 'no'],
    ['zh', '「他说『她说「不」了』然后走了」她解释说。', '不'],
    ['ru', '«Он сказал „она сказала «нет» ему“ мне», объяснил он.', 'нет'],
    /* straight from the corpus: se/charlotte-perkins-gilman_moving-the-mountain */
    ['en', '“Mother had an old storybook,” Nellie remarked, “where somebody said, ‘You can’t always have your “druthers” ’—like home.”', 'druthers'],
  ])('%s: depth-3 nesting is not fragmented into a one-word span', (lang, body, fragment) => {
    expect(speechOf(body, conventionsFor(lang)!)).not.toContain(fragment);
  });

});

describe('parser — #2315 defect 2: a gained secondary run must not cut a tag clause', () => {
  const ru = conventionsFor('ru')!;
  const tiered = { ...ru, secondaryQuotePairs: [['‘', '’']] as Array<[string, string]> };
  const roster = [{ id: 'anton', name: 'Антон' }];
  const speakersOf = (body: string, conv: typeof ru) =>
    parseChapterStructure(body, buildNameIndex(roster as never, conv))
      .flatMap((p) => p.spans)
      .filter((s) => s.kind === 'speech')
      .map((s) => [body.slice(s.start, s.end), s.speaker?.characterId ?? null]);

  /* POSITIVE CONTROL, and it must come first: without it a zero below could
     mean "the metric cannot read a speaker at all". */
  it('control: with no secondary pair the turn is attributed', () => {
    expect(speakersOf('«Привет», сказал ‘Антон’.', ru)).toEqual([['Привет', 'anton']]);
  });

  it('the tag keeps its name when the tier is declared', () => {
    expect(speakersOf('«Привет», сказал ‘Антон’.', tiered)).toEqual([['Привет', 'anton']]);
  });

  /* MUST STILL WORK: a genuine secondary-convention SECOND TURN, which the
     guard must admit. The discriminator is the sentence boundary after the
     tag, not the verb. */
  it('a genuine secondary-convention second turn is still recovered', () => {
    expect(speakersOf('«Привет», сказал Антон. ‘Пока’, сказал Антон.', tiered)).toEqual([
      ['Привет', 'anton'], ['Пока', 'anton'],
    ]);
  });
});

describe('parser — #2315 PR #2340 review, finding 1: the guard is polarity-inverted for verb-before-quote languages', () => {
  const zhTier: LanguageConventions = { ...conventionsFor('zh')!, secondaryQuotePairs: [['‘', '’'], ['"', '"']] };
  const jaTier: LanguageConventions = { ...conventionsFor('ja')!, secondaryQuotePairs: [['"', '"']] };
  const speechOf = (body: string, conv: LanguageConventions) =>
    parseChapterStructure(body, buildNameIndex([], conv))
      .flatMap((p) => p.spans)
      .filter((s) => s.kind === 'speech')
      .map((s) => body.slice(s.start, s.end));
  const speakersOf = (body: string, conv: LanguageConventions, roster: Array<{ id: string; name: string }>) =>
    parseChapterStructure(body, buildNameIndex(roster as never, conv))
      .flatMap((p) => p.spans)
      .filter((s) => s.kind === 'speech')
      .map((s) => [body.slice(s.start, s.end), s.speaker?.characterId ?? null]);

  /* CONTROL, comes first: this exact shape has no false-cognate verb-stem
     substring nearby and already worked before this fix — proves the
     failures below are specifically about the polarity/substring bug, not
     about zh/ja parsing generally. */
  it('zh: control — no stray verb-stem substring nearby, the turn already survived', () => {
    expect(speechOf('他走在马路上，‘再见’，安东说。', zhTier)).toContain('再见');
  });

  /* zh/ja's canonical dialogue-tag order is VERB then quote ("他说，'你好'"),
     the mirror image of the Latin trailing-tag shape ("'Hi,' he said") the
     guard's clause-before-candidate model was built for. With NO primary run
     anywhere in the paragraph, there is no already-captured turn for a tag to
     be attributing — the candidate IS the turn, and the guard's verb check
     should never even run. Compounding: zh/ja verb stems are single
     characters with no word-boundary to stop a false match — 道 inside 道路
     ("road"), 道 inside 知道 ("know"), 笑 inside 微笑 ("smile", a genuine BEAT
     verb, but narration describing action BEFORE the quote, not a trailing
     name-tag AFTER it). Reproduced from PR #2340 review finding 1. */
  it.each([
    ['zh: 道 substring inside 道路 ("road")', '他走在道路上，‘再见’，安东说。', '再见'],
    ['zh: 道 substring inside 知道 ("know")', '他不知道，‘再见’，安东说。', '再见'],
    ['zh: 笑 — a real beat verb, but it is narration before the quote', '她微笑着，‘你好’，安东说。', '你好'],
  ])('%s: the turn is not swallowed', (_label, body, turn) => {
    expect(speechOf(body, zhTier)).toContain(turn);
  });

  it('ja: the mirror shape — 笑 inside 苦笑い ("smile ruefully")', () => {
    expect(speechOf('彼女は苦笑いして、"こんにちは"、アントンは言った。', jaTier)).toContain('こんにちは');
  });

  /* GENUINE TURN, END TO END: the leading clause ("安东说，") IS a real tag —
     it's just BEFORE the turn, not after it. Once the guard stops swallowing
     the candidate, the existing narration->tag reclassification (below, in
     parseQuoteParagraph) and anchorSpansFromTags already attribute it
     correctly; nothing else needs to change for this to work. */
  it('zh: a genuine leading-tag turn is admitted AND attributed to the name in front of it', () => {
    expect(speakersOf('安东说，‘你好’。', zhTier, [{ id: 'anton', name: '安东' }])).toEqual([['你好', 'anton']]);
  });

  /* MUST STILL DECLINE: the Latin-mimicking trailing-name-tag shape in zh
     glyphs, with a PRIMARY run already captured before the tag. The 42-case
     attribution family (reopen-sweep.test.ts) already covers this across all
     six languages including zh/ja; re-asserted narrowly here as the one
     shape this fix must NOT touch. */
  it('zh: a trailing name-tag AFTER an already-captured primary turn is still declined', () => {
    expect(speakersOf('「你好」，说道‘安东’。', zhTier, [{ id: 'anton', name: '安东' }])).toEqual([
      ['你好', 'anton'],
    ]);
  });
});

describe('parser — #2315 PR #2340 review, finding 2: a non-terminal . or ; must not defeat the guard', () => {
  const ruTier: LanguageConventions = { ...conventionsFor('ru')!, secondaryQuotePairs: [['‘', '’']] };
  const enTier: LanguageConventions = { ...conventionsFor('en')!, secondaryQuotePairs: [['«', '»']] };
  const speakersOf = (body: string, conv: LanguageConventions, roster: Array<{ id: string; name: string }>) =>
    parseChapterStructure(body, buildNameIndex(roster as never, conv))
      .flatMap((p) => p.spans)
      .filter((s) => s.kind === 'speech')
      .map((s) => [body.slice(s.start, s.end), s.speaker?.characterId ?? null]);

  it('ru: a decimal point in the tag clause does not reset the sentence-boundary scan', () => {
    expect(speakersOf('«Привет», сказал в 3.30 ‘Антон’.', ruTier, [{ id: 'anton', name: 'Антон' }])).toEqual([
      ['Привет', 'anton'],
    ]);
  });

  /* RESIDUAL, accepted (PR #2340 round 2 finding F1): an earlier revision
     excluded a period preceded by a short capitalised word ("Mr.", "Dr.")
     from counting as a sentence boundary, to keep this case declining. That
     exclusion is a NAME filter, not a title filter — a short capitalised
     name ("Ana.", "Jean.", "Иван.") matches the identical shape, and
     excluding it lost a genuine SECOND turn entirely in ALL 11 of 11
     second-turn shapes in the 22-case short-name attribution family (see
     reopen-sweep.test.ts) — a materially worse harm than this one. Corpus
     prevalence
     settled it: 0 of 726,385 real paragraphs exhibit the abbreviation shape
     at all, so the exclusion bought nothing measured. Pinned here as a
     known, accepted gap rather than silently reworked to keep passing. */
  it('en: an abbreviation period ("Mr.") in the tag clause is NOT specially handled — a known, accepted residual (PR #2340 F1)', () => {
    expect(speakersOf('“Hi,” said Mr. «Anton».', enTier, [{ id: 'anton', name: 'Anton' }])).toEqual([
      ['Hi,', null], ['Anton', null],
    ]);
  });

  it('ru: a semicolon in the tag clause does not terminate it — ; is not a sentence boundary', () => {
    // "вчера" (yesterday), not "он" — ru's addressee-disambiguation in
    // findSubjectName treats a subject PRONOUN between the verb and the name
    // as proof the name isn't the speaker (by design, unrelated to this
    // fix); an adverb there isn't a pronoun and doesn't trigger it.
    expect(speakersOf('«Привет», сказал вчера; ‘Антон’ кивнул.', ruTier, [{ id: 'anton', name: 'Антон' }])).toEqual([
      ['Привет', 'anton'],
    ]);
  });

  it('en: a mid-clause ellipsis does not terminate the scan', () => {
    expect(speakersOf('“Hi,” said… «Anton».', enTier, [{ id: 'anton', name: 'Anton' }])).toEqual([
      ['Hi,', 'anton'],
    ]);
  });

  /* MUST STILL WORK: a genuine sentence-ending period, short word or not
     ("он.", "Ana.") must still count as a real boundary — already covered by
     the existing "a genuine secondary-convention second turn is still
     recovered" test above (`он.`) and by the short-name attribution family
     in reopen-sweep.test.ts (`Ana.`/`Jean.`/`Иван.`/`Ann.`); not
     re-duplicated here. */
});

describe('parser — #2315 / #2346 known gap: the tag-clause guard is inert when no primary run precedes the candidate', () => {
  /* PR #2340 round 2 finding F2, title corrected in round 3 (finding C2):
     `precededByPrimaryRun` is set only for a primary run whose
     `end <= cand.start` — the real condition is "no primary run ENDS BEFORE
     this candidate", not "no primary run anywhere in the paragraph". A
     paragraph CAN carry a primary run and still be fully inert for a
     candidate that sits before it — the third case below (`Said «Anton»,
     "Hi there."`) is exactly that: `"…"` IS an `en` primary pair, so this
     paragraph has a primary run, just one that comes AFTER «Anton» rather
     than before it.

     The obvious repair (check `out`, i.e. primary + already-accepted
     secondary runs, instead of `primaryRuns` alone) fixes these three cases
     but re-declines 5,892 genuine spans in one real Chinese book
     (`pg/zh/23835.txt`) at corpus scale — reinstating round 1's MAJOR
     finding under a different trigger. The real fix needs a discriminator
     that separates "the verb belongs to the PRECEDING turn's trailing tag"
     (decline) from "the verb introduces the FOLLOWING turn" (admit) — a
     word-order typology question with more than one defensible encoding,
     which is why this is filed rather than guessed:
     https://github.com/dudarenok-maker/Castwright/issues/2346.

     Measured exposed population against #2286's actual tables: 2,202 real
     corpus paragraphs (paragraph-level; a run-level measurement — a primary
     run exists but doesn't precede — finds 2,221 paragraphs / 8,802 inert
     runs, confirming the paragraph-level figure is a conservative
     under-count, not an over-count). A RAW two-secondary-spans-around-a-tag
     proxy fires on 1,164 of the 2,202 — **but PR #2340 round 3 finding C1
     found that raw count overstates the harm by ~100×**: it fires on an
     ordinary correctly-parsed two-turn paragraph just as readily as on the
     harmful shape, and for 94% of its mass (the same one book) it is the
     former. Classified (generous upper bound: short, unpunctuated, <=3
     words / <=5 CJK characters), the true figure is <=21 of 1,164 (1.8%).
     **Do not target the raw 1,164 for reduction — #2346 has the full
     breakdown and says this explicitly.** Pinned here as a KNOWN, TRACKED
     gap — this test pins DEFECT A (the guard is INERT where no primary run
     precedes the candidate), which #2346's design accepted and priced rather
     than fixed; it is expected to keep passing. The shipped change is defect B
     (the guard FIRING on a leading tag, #2427), a disjoint population separated
     by `precededByPrimaryRun` — never average the two. Delete this test only if
     defect A is itself fixed, not adjusted to pass again. */
  const ruTier: LanguageConventions = { ...conventionsFor('ru')!, secondaryQuotePairs: [['‘', '’']] };
  const enTier: LanguageConventions = { ...conventionsFor('en')!, secondaryQuotePairs: [['«', '»']] };
  const speakersOf = (body: string, conv: LanguageConventions, roster: Array<{ id: string; name: string }>) =>
    parseChapterStructure(body, buildNameIndex(roster as never, conv))
      .flatMap((p) => p.spans)
      .filter((s) => s.kind === 'speech')
      .map((s) => [body.slice(s.start, s.end), s.speaker?.characterId ?? null]);

  it('ru: a whole paragraph in one secondary pair loses both speakers (#2346)', () => {
    expect(speakersOf('‘Привет’, сказал ‘Антон’.', ruTier, [{ id: 'anton', name: 'Антон' }])).toEqual([
      ['Привет', null], ['Антон', null],
    ]);
  });

  it('en: a whole paragraph in one secondary pair loses both speakers (#2346)', () => {
    expect(speakersOf('«Hi», said «Anton».', enTier, [{ id: 'anton', name: 'Anton' }])).toEqual([
      ['Hi', null], ['Anton', null],
    ]);
  });

  it('en: a leading-tag secondary-only turn loses its speaker too (#2346)', () => {
    expect(speakersOf('Said «Anton», "Hi there."', enTier, [{ id: 'anton', name: 'Anton' }])).toEqual([
      ['Anton', null], ['Hi there.', null],
    ]);
  });
});

describe('parser — #2315 residuals, accepted (design § Residuals)', () => {
  const speechOf = (body: string, conv: LanguageConventions) =>
    parseChapterStructure(body, buildNameIndex([], conv))
      .flatMap((p) => p.spans)
      .filter((s) => s.kind === 'speech')
      .map((s) => body.slice(s.start, s.end));

  /* 1a — the CROSS-GLYPH straddle. This interval geometry is byte-for-byte a
     legitimate nest, and it occurs in 5,267 of 239,725 real corpus paragraphs
     where it is overwhelmingly correct. Every rule that acts on it was
     measured: `R2` removes 601,392 characters of real speech; `R4` lets a
     quoted word in narration change how a later turn parses. */
  it('residual 1a: a cross-glyph straddle still swallows the next turn', () => {
    expect(
      speechOf('«Hola», dijo él, mirando el “cartel de Fausto. «Y tú», preguntó ella, cerca de la galería”.', conventionsFor('es')!),
    ).toEqual(['Hola', 'cartel de Fausto. «Y tú», preguntó ella, cerca de la galería']);
  });
  /* 1b — the SYMMETRIC delimiter. With `"` the opener and the closer are the
     same character, so an odd count means one is unpaired and nothing local can
     say which. Irreducible: even `R2`, the ceiling, leaves this class. */
  it('residual 1b: a stray ASCII " still swallows the next turn', () => {
    expect(
      speechOf('“Hi”, he said, passing the "Faust poster. "Bye", she said, near the gallery".', conventionsFor('en')!),
    ).toEqual(['Hi', 'Faust poster. ', ', she said, near the gallery']);
  });
  /* 3 — depth >= 3 nesting is STILL mis-parsed; `main` truncates at the
     depth-3 closer and this change leaves that untouched. Pinned so the
     pre-existing defect is visible rather than assumed fixed. */
  it('residual 3: depth-3 nesting is still truncated at the depth-3 closer', () => {
    expect(speechOf('“He told me, ‘She said “no” to him,’ and walked off,” Mary explained.', conventionsFor('en')!))
      .toEqual(['He told me, ‘She said “no']);
  });
});

describe('parser — #2315 PR #2340 review finding 3: the re-open bound is not quadratic', () => {
  /* Pre-fix, an accepted run advanced the scan past its own closer, so each
     opener occurrence cost one forward closer-scan. The re-open bound alone
     (`pos = cut`) resumes only two characters past a re-opened glyph, so a
     paragraph with N consecutive same-glyph re-opens and no real closer
     until the very end paid a full closer-scan N times: O(n^2). Measured
     pre-fix on this exact input: len 64,001 took 4,625ms (x10,381 over the
     pre-#2315 baseline). The REOPEN_CHAIN_LIMIT bound in scanQuoteRuns caps
     this to O(REOPEN_CHAIN_LIMIT * n) — linear in the input length. Every
     length gets a generous ceiling (not a tight one, to avoid flaking on a
     loaded CI runner) — the point is bounding catastrophic quadratic growth,
     not chasing a specific millisecond figure. */
  const en = conventionsFor('en')!;
  const idx = buildNameIndex([], en);

  it.each([8001, 16001, 32001, 64001])('len %i completes in well under a second', (n) => {
    const line = '“a'.repeat((n - 1) / 2) + '”';
    expect(line.length).toBe(n);
    const start = performance.now();
    parseChapterStructure(line, idx);
    const ms = performance.now() - start;
    expect(ms, `took ${ms.toFixed(1)}ms`).toBeLessThan(750);
  });
});

describe('parser — #6028 a quoted fragment embedded in narration is not speech (dash-dialogue languages)', () => {
  /* Rule R21 at N=6, docs/testing/6028-embedded-quote-calibration.md. All sentences
     below are synthetic; the rule only applies to es, fr, ru (conventions with
     `dialogueOpen`). `kinds` returns [kind, text] per span. */
  const kinds = (body: string, lang: string) =>
    spansOf(parseChapterStructure(body, buildNameIndex([], conventionsFor(lang)!))).map((s) => [
      s.kind,
      body.slice(s.start, s.end),
    ]);
  const speech = (body: string, lang: string) => kinds(body, lang).filter(([k]) => k === 'speech').map(([, t]) => t);

  it('(a) ru: a quoted nickname mid-sentence is one narration span, no speech', () => {
    const body = 'Он купил лодку, которую все звали «Ласточка», и вышел в море.';
    expect(kinds(body, 'ru')).toEqual([['narration', body]]);
  });
  it('(b) ru: a quoted short saying in narration yields no speech', () => {
    const body = 'Над дверью висела табличка с надписью «без стука не входить» и никто не смел её снять.';
    expect(speech(body, 'ru')).toEqual([]);
    expect(kinds(body, 'ru')).toEqual([['narration', body]]);
  });
  // Review pass 1: an all-embedded paragraph has no emitted run, so its whole-paragraph
  // narration span must never be reclassified `tag`, whatever speech/beat stem it holds.
  it('(a) an all-embedded paragraph holding a beat or speech stem stays one narration span', () => {
    const ruBeat = 'Он улыбнулся и купил лодку, которую все звали «Ласточка».';
    // The speech stem sits outside the quote's lookback window, so the run stays embedded.
    const ruSpeech = 'Он сказал об этом давно, а потом купил лодку, которую все звали «Ласточка».';
    const frBeat = 'Paul sourit en regardant le bateau «Hirondelle».';
    expect(kinds(ruBeat, 'ru')).toEqual([['narration', ruBeat]]);
    expect(kinds(ruSpeech, 'ru')).toEqual([['narration', ruSpeech]]);
    expect(kinds(frBeat, 'fr')).toEqual([['narration', frBeat]]);
  });
  it('(c) ru: a quote introduced by a speech verb and a colon is still speech', () => {
    expect(kinds('Он сказал: «Иди» и ушёл.', 'ru')).toEqual([
      ['tag', 'Он сказал: '],
      ['speech', 'Иди'],
      ['narration', ' и ушёл.'],
    ]);
  });
  it('(c) fr: a quote followed by a comma and a tag verb is still speech', () => {
    expect(speech('Le bateau «Hirondelle», dit Paul, partit.', 'fr')).toEqual(['Hirondelle']);
  });
  it('(d) a dash turn keeps its speech; an embedded quote in a neighbouring narration paragraph does not become speech', () => {
    const body = '— Мы плывём на «Ласточке», — сказал Антон.\nОн купил лодку, которую все звали «Ласточка», и вышел в море.';
    expect(speech(body, 'ru')).toEqual(['Мы плывём на «Ласточке»,']);
  });
  it('(d) a dash paragraph is never touched by the rule: the quoted fragment stays in its speech', () => {
    expect(kinds('— Мы плывём, — сказал Антон, — на «Ласточке» к берегу.', 'ru')).toEqual([
      ['speech', 'Мы плывём,'],
      ['tag', ' — сказал Антон,'],
      ['speech', ' — на «Ласточке» к берегу.'],
    ]);
  });
  it('(e) en, the same shape, is unchanged: a quote is a run there', () => {
    expect(speech('He bought a boat everyone called «Swallow» and sailed.', 'en')).toEqual(['Swallow']);
  });
  it('(e) en/de: the rule does not apply (no dialogueOpen) even for a fragment with no tag', () => {
    expect(speech('He bought the boat «Swallow» and sailed.', 'en')).toEqual(['Swallow']);
    expect(speech('Er kaufte das Boot „Schwalbe“ und fuhr los.', 'de')).toEqual(['Schwalbe']);
  });
  it('(f) es/fr: the same fragment shape is embedded narration', () => {
    expect(speech('Compró un barco que todos llamaban «la Golondrina» y se fue.', 'es')).toEqual([]);
    expect(speech('Elle acheta un bateau que tous appelaient «Hirondelle» et partit.', 'fr')).toEqual([]);
  });
  it('(f) word count: 6 words is embedded, 7 words stays speech', () => {
    expect(speech('Il acheta le bateau «Hirondelle blanche de la mer bleue» et partit.', 'fr')).toEqual([]);
    expect(speech('Il acheta le bateau «Hirondelle blanche de la mer bleue claire» et partit.', 'fr')).toEqual([
      'Hirondelle blanche de la mer bleue claire',
    ]);
  });
  it('(f) sentence-final punctuation inside the run keeps it speech', () => {
    expect(speech('Il acheta le bateau «Quelle belle hirondelle!» et partit.', 'fr')).toEqual(['Quelle belle hirondelle!']);
  });
  it('(f) a run ending in a comma inside the closer (a tag follows) stays speech', () => {
    expect(speech('«Je ne pars pas,» implora Paul.', 'fr')).toEqual(['Je ne pars pas,']);
  });
  it('(f) a colon-introduced run over 2 words stays speech; up to 2 words is embedded', () => {
    expect(speech('Il lut le mot suivant: «bateau de pêche» et partit.', 'fr')).toEqual(['bateau de pêche']);
    expect(speech('Il lut le mot suivant: «bateau» et partit.', 'fr')).toEqual([]);
  });
  it('(f) a run that opens with a dash is never a fragment', () => {
    expect(speech('Il acheta le bateau «— Hirondelle» et partit.', 'fr')).toEqual(['— Hirondelle']);
  });
  it('(f) a quote with no narration beside it in its sentence stays speech', () => {
    expect(speech('«Hirondelle»', 'fr')).toEqual(['Hirondelle']);
  });

  // #6060: a tag verb straight after the closing mark keeps the quote as speech.
  it.each([
    ['«Montez sur cette table» dit-il à Dantès.', 'Montez sur cette table'],
    ['«Gardär» dit-il seulement.', 'Gardär'],
    ['«Je ne crois pas» répondit sur le même ton la première', 'Je ne crois pas'],
    ['«Tva», fait-il.', 'Tva'],
    ['«La vérité en marche», ricanait-il...', 'La vérité en marche'],
    ['«Faisons semblant de dormir» pensa Iliine.', 'Faisons semblant de dormir'],
    ['«Tu bois l\'eau de ta citerne» dit la Bible.', 'Tu bois l\'eau de ta citerne'],
    ['«C\'est le rêve d\'un géant» s\'écriait le peintre.', 'C\'est le rêve d\'un géant'],
  ])('(#6060) fr: postposed tag verb keeps speech: %s', (body, quote) => {
    expect(speech(body, 'fr')).toEqual([quote]);
  });
  it('(#6060) es: a postposed dijo keeps the quote as speech, with or without a comma', () => {
    expect(speech('«Vámonos ya» dijo Pedro a todos.', 'es')).toEqual(['Vámonos ya']);
    expect(speech('«Vámonos ya», respondió Pedro a todos.', 'es')).toEqual(['Vámonos ya']);
    expect(speech('«Qué raro» pensó Pedro en la puerta.', 'es')).toEqual(['Qué raro']);
  });
  it('(#6060) guard: an embedded fragment followed by a non-tag word is still narration', () => {
    expect(speech('Le mot «tva» revient souvent dans ce livre.', 'fr')).toEqual([]);
    expect(speech('La palabra «tva» vuelve a menudo en el libro.', 'es')).toEqual([]);
  });

  // #6028 review pass 1: genuine turns the tag-verb test dropped, each speech on `main`.
  describe('(#6062) a tag the verb test used to miss keeps the quote as speech, speaker anchored', () => {
    const named = (lang: string, ...people: Array<[string, string]>) =>
      buildNameIndex(people.map(([id, name]) => ({ id, name })), conventionsFor(lang)!);
    const anchored = (body: string, index: ReturnType<typeof named>) =>
      spansOf(parseChapterStructure(body, index))
        .filter((s) => s.kind === 'speech')
        .map((s) => [body.slice(s.start, s.end), s.speaker?.characterId]);
    const fr = named('fr', ['paul', 'Paul'], ['porthos', 'Porthos'], ['aramis', 'Aramis']);
    const es = named('es', ['pedro', 'Pedro']);

    it('row 1: a clitic before the verb (`lui dit`) does not hide it', () => {
      expect(anchored('«Viens» lui dit Paul.', fr)).toEqual([['Viens', 'paul']]);
    });
    it('row 2: `lui répondit`', () => {
      expect(anchored('«Bien» lui répondit Paul.', fr)).toEqual([['Bien', 'paul']]);
    });
    it('row 3: a reflexive before the verb (`se demanda`)', () => {
      expect(anchored('«Pourquoi pas» se demanda Paul.', fr)).toEqual([['Pourquoi pas', 'paul']]);
    });
    it('row 4: es `le dijo`', () => {
      expect(anchored('«Vámonos ya» le dijo Pedro.', es)).toEqual([['Vámonos ya', 'pedro']]);
    });
    it('row 5: a tag verb 4 words before the run (the owner-decided look-back)', () => {
      expect(
        anchored('Paul se tourna vers elle et lui dit à voix basse «Viens» avant de partir.', fr),
      ).toEqual([['Viens', 'paul']]);
    });
    it('row 6: a French inversion after the closer is a tag, whatever the verb', () => {
      expect(anchored('Paul hésita. «Bien», sourit-il en se levant.', fr).map(([t]) => t)).toEqual(['Bien']);
      expect(speech('«Bien», sourit-il en se levant.', 'fr')).toEqual(['Bien']);
      expect(speech('«En l’honneur du vivant», lut-il à voix haute.', 'fr')).toEqual(['En l’honneur du vivant']);
      expect(speech('«Bien», sourit-t-elle en se levant.', 'fr')).toEqual(['Bien']);
    });
    it('row 7: s’écrièrent (the apostrophe splits the word, the stem is `écri`)', () => {
      expect(
        anchored('«Et vous avez eu raison», s’écrièrent Porthos et Aramis.', fr).map(([t]) => t),
      ).toEqual(['Et vous avez eu raison']);
      expect(speech('«Quel beau jour» s’écria Paul.', 'fr')).toEqual(['Quel beau jour']);
    });
    it('row 8: es `pensé` (first person) is a tag verb', () => {
      expect(speech('«Tiene razón», pensé recordando la escena.', 'es')).toEqual(['Tiene razón']);
    });
    it('row 9: ru `», — <verb>` is an author\'s-words construction, a tag', () => {
      const ruIdx = named('ru', ['anton', 'Антон']);
      expect(anchored('Антон вздохнул. «Ладно», — улыбнулся Антон.', ruIdx)).toEqual([['Ладно', 'anton']]);
    });
    it('the language\'s own speech/beat verb stems join the list (es `sonrió`)', () => {
      expect(speech('«Gracias» sonrió Pedro a todos.', 'es')).toEqual(['Gracias']);
    });
    it('a bracketed numeric footnote marker after the closer does not hide the tag verb', () => {
      expect(
        speech('"Pape satán, pape satán aleppe"[8] comenzó a gritar Plutón.', 'es'),
      ).toEqual(['Pape satán, pape satán aleppe']);
      expect(speech('«Gracias»[12] dijo Pedro a todos.', 'es')).toEqual(['Gracias']);
      expect(speech('«Viens»[3], lui dit Paul.', 'fr')).toEqual(['Viens']);
    });
    it('guard: a footnote marker followed by a non-tag word is still an embedded fragment', () => {
      expect(speech('Le mot «tva»[8] le premier revient souvent.', 'fr')).toEqual([]);
    });
    it('guard: a clitic followed by a non-tag word is still an embedded fragment', () => {
      expect(speech('Le mot «tva» le premier revient souvent.', 'fr')).toEqual([]);
    });
  });

  // #6062 pass 2: the conventions' stems are substring-shaped (`cont`, `rí`, `cri`,
  // `dit`, `пожа`), so they must not be matched as word starts next to a fragment.
  describe('(#6062) word-shaped stems: a look-alike word before a fragment is not a tag verb', () => {
    it('es `río` is not the beat stem `rí`', () => {
      expect(speech('Pescaban en el río «Manzanares» cada verano.', 'es')).toEqual([]);
    });
    it('es `contra` is not the speech stem `cont`', () => {
      expect(speech('Luchaba contra el «spleen» cada tarde.', 'es')).toEqual([]);
    });
    it('fr `crime` is not the speech stem `cri`', () => {
      expect(speech('Il fut accusé du crime de «séduction» devant tous.', 'fr')).toEqual([]);
    });
    it('fr `dite` is not the whole word `dit`', () => {
      expect(
        speech('Le cachalot donne une huile dite «blanc de baleine» très recherchée.', 'fr'),
      ).toEqual([]);
    });
    it('ru `отрезок` is not the speech stem `отрез`', () => {
      expect(speech('Он взял отрезок «Ласточка» и ушёл.', 'ru')).toEqual([]);
    });
    it('ru `пожар` is not the beat stem `пожа`', () => {
      expect(speech('Был пожар на барже «Ласточка» вчера.', 'ru')).toEqual([]);
    });
    it('the beat verbs the conventions list still tag a turn', () => {
      expect(speech('«Bien», sourit Paul.', 'fr')).toEqual(['Bien']);
      expect(speech('«Vamos», sonrió Pedro.', 'es')).toEqual(['Vamos']);
      expect(speech('«Ладно» — кивнул Антон.', 'ru')).toEqual(['Ладно']);
    });
  });

  // #6062 pass 3: postposed es speech verbs whose form the stem list does not
  // enumerate. They tag a turn only as the first word after the closer.
  describe('(#6062) es postposed speech verbs the shared stem list lacks', () => {
    it('`advirtió` straight after the closer keeps the quote as speech', () => {
      expect(speech('Pedro dudó. «No me conviene», advirtió.', 'es')).toEqual(['No me conviene']);
    });
    it('`reflexionaba` straight after the closer keeps the quote as speech', () => {
      expect(speech('«Dios nos conserve el juicio», reflexionaba la señora.', 'es')).toEqual([
        'Dios nos conserve el juicio',
      ]);
    });
    it('`repetía` straight after the closer keeps the quote as speech', () => {
      expect(speech('Ana miró el camino. «Feo cuando llueve», repetía.', 'es')).toEqual(['Feo cuando llueve']);
    });
    it('`repetían` straight after the closer keeps the quote as speech', () => {
      expect(speech('«Esta noche baile», repetían las vecinas del pueblo.', 'es')).toEqual(['Esta noche baile']);
    });
    it('a `[n]` footnote marker after the closer does not hide a comma-right tag verb', () => {
      const line = 'empezó a gritar la fiera boca.';
      expect(speech(`«Raphel mai», ${line}`, 'es')).toEqual(['Raphel mai']);
      expect(speech(`«Raphel mai»[40], ${line}`, 'es')).toEqual(['Raphel mai']);
    });
    it('a `[n]` footnote marker before the ru `», —` tag construction does not hide it', () => {
      expect(speech('«Ну и ну», — хохотнул Антон.', 'ru')).toEqual(['Ну и ну']);
      expect(speech('«Ну и ну»[3], — хохотнул Антон.', 'ru')).toEqual(['Ну и ну']);
    });
    it('a `[n]` marker alone beside a stand-alone spoken sentence is not narration (condition 1)', () => {
      expect(speech('Pedro se volvió. «Ven aquí».', 'es')).toEqual(['Ven aquí']);
      expect(speech('Pedro se volvió. «Ven aquí»[3]', 'es')).toEqual(['Ven aquí']);
    });
    it('the same verbs BEFORE a fragment (the look-back) do not make it speech', () => {
      expect(speech('Repetía entre sollozos el «mea culpa» cada noche.', 'es')).toEqual([]);
      expect(speech('Advirtió a los «camaradas» del peligro.', 'es')).toEqual([]);
    });
  });
});

describe('parser — #6388 a curly opening mark printed where only a closing one can stand', () => {
  const en = conventionsFor('en')!;
  const names = buildNameIndex([{ id: 'mary', name: 'Mary' }], en);
  const speechOf = (body: string, index = names) =>
    parseChapterStructure(body, index)
      .flatMap((p) => p.spans)
      .filter((s) => s.kind === 'speech')
      .map((s) => body.slice(s.start, s.end).trim());

  it.each([
    ['a dash', '‘It is standard-‘ She shrugged. ‘Go,’ she said.', ['It is standard-', 'Go,']],
    ['an ellipsis', '‘Wait…‘ He left. ‘Go,’ she said.', ['Wait…', 'Go,']],
    ['a double mark', '“Stop—“ He ran. “Go,” she said.', ['Stop—', 'Go,']],
    ['the line end', '‘Yes,‘', ['Yes,']],
    ['a space at the line end', '‘I will tell you. ‘  \nShe turned away.', ['I will tell you.']],
    ['an apostrophe further on', '‘It is standard-‘ She didn’t wait.', ['It is standard-']],
  ])('reads it as the closing mark behind %s', (_where, body, speech) => {
    expect(speechOf(body)).toEqual(speech);
  });

  it('leaves it an opening mark when a real closing one follows on the line', () => {
    expect(speechOf('Fives —“ sweeps the board.”')).toEqual(['sweeps the board.']);
    const nested = 'Fives —‘ sweeps the board.’';
    expect(repairMisprintedClosers(nested)).toBe(nested);
  });

  it.each([
    'He read: “ ‘Do not go,’ he said',
    'He sold the miners‘ houses.',
    'It‘s late.',
    'She said: ‘ wait',
    'He said “Go',
    'A word,“then more',
  ])('leaves the mark as printed: %s', (line) => {
    expect(repairMisprintedClosers(line)).toBe(line);
  });

  it.each([...',.!?…—–;:-*_'])('takes a mark behind %s for a closing one', (behind) => {
    expect(repairMisprintedClosers(`‘Wait${behind}‘ She left.`)).toBe(`‘Wait${behind}’ She left.`);
    expect(repairMisprintedClosers(`‘Wait${behind}  ‘`)).toBe(`‘Wait${behind}  ’`);
  });

  it.each(['“’Twas late”', '"’Twas late"'])(
    'takes no dropped letter behind a double mark for the closing one: %s',
    (quoted) => {
      expect(repairMisprintedClosers(`‘We were told-‘ She read ${quoted} aloud.`)).toBe(
        `‘We were told-’ She read ${quoted} aloud.`,
      );
    },
  );

  it('replaces one character with one, so that offsets stay', () => {
    const body = 'One.\n‘It is standard-‘ She shrugged.\n“Stop—“ He ran.';
    expect(repairMisprintedClosers(body)).toBe(
      'One.\n‘It is standard-’ She shrugged.\n“Stop—” He ran.',
    );
    const spans = parseChapterStructure(body, names).flatMap((p) => p.spans);
    expect(body.slice(spans.at(-1)!.start, spans.at(-1)!.end)).toBe(' He ran.');
  });

  it.each([
    ['ru', 'Он крикнул: „Стой—“ и ушёл.', 'Стой—'],
    ['de', 'Er rief „Komm—“ und ging.', 'Komm—'],
  ])('does not touch a chapter in %s, where “ closes', (language, body, said) => {
    const index = buildNameIndex([], conventionsFor(language)!);
    expect(speechOf(body, index)).toEqual([said]);
  });
});

describe('parser — #6493 a tag inside a line (es, fr)', () => {
  const roster = [{ id: 'ana', name: 'Ana' }, { id: 'juan', name: 'Juan' }, { id: 'paul', name: 'Paul' }];
  const cut = (lang: string, line: string): string[] => {
    const index = buildNameIndex(roster, conventionsFor(lang)!);
    return spansOf(parseChapterStructure(line, index)).map(
      (s) => `${s.kind}: ${line.slice(s.start, s.end).trim()}`,
    );
  };

  it.each([
    ['—No lo sé —dijo Ana—. Mañana veremos.', ['speech: No lo sé', 'tag: —dijo Ana—.', 'speech: Mañana veremos.']],
    ['--No lo sé --dijo Ana--, pero ya veremos.', ['speech: -No lo sé', 'tag: --dijo Ana--,', 'speech: pero ya veremos.']],
    ['—¿Vienes? —preguntó Juan—. Te espero.', ['speech: ¿Vienes?', 'tag: —preguntó Juan—.', 'speech: Te espero.']],
    ['—¿Vienes —preguntó Juan—, o te quedas?', ['speech: ¿Vienes', 'tag: —preguntó Juan—,', 'speech: o te quedas?']],
    ['—No puedo —le respondió Ana.', ['speech: No puedo', 'tag: —le respondió Ana.']],
    ['--Sí. --Y después añadió--: No.', ['speech: -Sí. --Y después añadió--: No.']],
    ['—¿Ya? —preguntó Ana. —¿Seguro?', ['speech: ¿Ya?', 'tag: —preguntó Ana.', 'speech: —¿Seguro?']],
    ['—Ven —agregó Juan—. Ya.', ['speech: Ven', 'tag: —agregó Juan—.', 'speech: Ya.']],
    ['--Sí --dijo Ana--. --Y calló.', ['speech: -Sí', 'tag: --dijo Ana--.', 'speech: --Y calló.']],
  ])('es: %s', (line, expected) => {
    expect(cut('es', line)).toEqual(expected);
  });

  it.each([
    /* An aside with no tag verb. */
    '—El rey —el viejo, no el nuevo— ha muerto.',
    /* A speaker cut off in mid-word. */
    '—Quería decirte que— No importa.',
    /* A dash before a word that only contains a verb stem. */
    '—Era todo —mentira— y lo sabes.',
    /* The dash that opens the turn opens no tag. */
    '—dijo que vendría.',
    /* A spaced dash is an aside in Spanish. */
    '—Hazlo — dijo mi madre.',
    /* A hyphen inside a word is no dash. */
    '—Tiene mucho de sabe-decir.',
    /* A list. */
    '—Trae pan —dos barras—, vino y queso.',
    /* A tag whose closing dash was lost: what follows it may be speech. */
    '—Es el caso —respondió la mujer —que está muy lejos.',
  ])('es keeps one speech span: %s', (line) => {
    expect(cut('es', line)).toEqual([`speech: ${line.slice(1)}`]);
  });

  it('es: a dash aside in narration is left alone', () => {
    const line = 'La casa —dijo ella que era vieja— ardió.';
    expect(cut('es', line)).toEqual([`narration: ${line}`]);
  });

  it.each([
    ['— Je ne sais pas, dit Paul, nous verrons.', ['speech: Je ne sais pas,', 'tag: dit Paul,', 'speech: nous verrons.']],
    ['— Viens-tu ? demanda Paul. Je reste.', ['speech: Viens-tu ?', 'tag: demanda Paul.', 'speech: Je reste.']],
    ['— Non, répondit-il. Jamais.', ['speech: Non,', 'tag: répondit-il.', 'speech: Jamais.']],
    ['— Sortez ! s’écria la femme.', ['speech: Sortez !', 'tag: s’écria la femme.']],
    ['— Eh bien, dit M. Paul, partons.', ['speech: Eh bien,', 'tag: dit M. Paul,', 'speech: partons.']],
    ['— Et vous, avait-elle dit, venez.', ['speech: Et vous,', 'tag: avait-elle dit,', 'speech: venez.']],
    ['— Écoute — dit Paul — je pars.', ['speech: Écoute', 'tag: — dit Paul —', 'speech: je pars.']],
    ['« Non, dit Paul, jamais. »', ['speech: Non,', 'tag: dit Paul,', 'speech: jamais.']],
  ])('fr: %s', (line, expected) => {
    expect(cut('fr', line)).toEqual(expected);
  });

  it.each([
    /* A verb of saying that is part of what is said. */
    '— Il part demain, dit-on, et sans un sou.',
    '— Si tu le vois, dis-le à ton frère.',
    '— Reste ici, demande à Paul de venir.',
    '— Quand on a menti, dis la vérité ensuite.',
    '— Tu sais, il dit toujours cela.',
    '— Ce soir, avait-il froid ?',
    '— Puis, continua tout droit.',
    '— Attends, voyait la scène.',
    '— Du pain, du vin, du fromage.',
  ])('fr keeps one speech span: %s', (line) => {
    expect(cut('fr', line)).toEqual([`speech: ${line.slice(2)}`]);
  });

  it('fr: ends a tag behind a hyphenated initial, not inside it', () => {
    expect(cut('fr', '— Sans doute, s’écria J.-T. Paul. Pour moi, non.')).toEqual([
      'speech: Sans doute,',
      'tag: s’écria J.-T. Paul.',
      'speech: Pour moi, non.',
    ]);
  });

  it('es: a tag with no closing dash ends with its first sentence', () => {
    expect(cut('es', '—No —dijo el Sr. Juan, serio. Y calló.')).toEqual([
      'speech: No',
      'tag: —dijo el Sr. Juan, serio.',
      'speech: Y calló.',
    ]);
    expect(cut('es', '—No —repuso Ana, como quien dice «amén».')).toEqual([
      'speech: No',
      'tag: —repuso Ana, como quien dice «amén».',
    ]);
  });

  it.each([
    '—¿Sabéis —añadió Juan, que nunca vino?',
    '—Ni rezos —gritaba, ¡mira el santo!',
  ])('es: no tag where an unclosed one runs into a question or a shout: %s', (line) => {
    expect(cut('es', line)).toEqual([`speech: ${line.slice(1)}`]);
  });

  it.each([
    ['es', '—No —dijo Ana—. Nunca.'],
    ['fr', '— Bien, dit Paul, qui sortit.'],
  ])('%s: a tag found inside a line anchors no speaker', (lang, line) => {
    const index = buildNameIndex(roster, conventionsFor(lang)!);
    const spans = spansOf(parseChapterStructure(line, index));
    expect(spans.filter((s) => s.speaker)).toEqual([]);
  });

  it('es: a tag already read behind `?` still anchors both sides', () => {
    const index = buildNameIndex(roster, conventionsFor('es')!);
    const spans = spansOf(parseChapterStructure('—¿Ya? —preguntó Ana—. Vamos.', index));
    expect(spans.filter((s) => s.kind === 'speech').map((s) => s.speaker?.characterId)).toEqual([
      'ana',
      'ana',
    ]);
  });

  /* With no space the old `, —` cut and the inline one start at the same place. */
  it.each([
    ['es', '—¡Ya!—gritó Ana.', 'ana'],
    ['es', '—¿Ya?—preguntó Ana—. Vamos.', 'ana'],
    ['es', '—Claro,—contestó Juan.', 'juan'],
    ['fr', '— Oui,— dit Paul.', 'paul'],
  ])('%s: the tag `%s` reads behind punctuation keeps naming the speaker', (lang, line, who) => {
    const index = buildNameIndex(roster, conventionsFor(lang)!);
    const spans = spansOf(parseChapterStructure(line, index));
    expect(spans.filter((s) => s.kind === 'tag').map((s) => s.noAnchor)).toEqual([undefined]);
    expect(spans.find((s) => s.kind === 'speech')?.speaker?.characterId).toBe(who);
  });

  it.each([
    '—Es tarde —dicho sea de paso— para salir.',
    '—Vino —alegre como siempre— a verme.',
  ])('es: an aside is not a tag: %s', (line) => {
    expect(cut('es', line).map((s) => s.split(':')[0])).toEqual(['speech']);
  });

  it.each(['alegó', 'alegaba', 'alega'])('es: `%s` still opens a tag', (verb) => {
    expect(cut('es', `—Yo no fui —${verb} Ana—. Créame.`)).toEqual([
      'speech: Yo no fui',
      `tag: —${verb} Ana—.`,
      'speech: Créame.',
    ]);
  });

  /* The reach of an earlier tag runs on over a tag that names nobody. */
  it.each([
    ['es', 'Ana contestó: «No lo sé —añadió—, mañana veremos.» Y luego: «Adiós.»'],
    ['fr', 'Ana répondit: «Je ne sais pas, ajouta-t-elle, nous verrons.» Et puis: «Adieu.»'],
  ])('%s: a later quotation still hears the tag before a cut one', (lang, line) => {
    const index = buildNameIndex(roster, conventionsFor(lang)!);
    const spans = spansOf(parseChapterStructure(line, index));
    expect(spans.filter((s) => s.kind === 'speech').map((s) => s.speaker?.characterId)).toEqual([
      'ana',
      'ana',
      'ana',
    ]);
  });

  it('fr: a tag ended by a comma and a dash hands the line back to speech', () => {
    expect(cut('fr', '— Halte ! cria-t-il,—car il faut attendre.')).toEqual([
      'speech: Halte !',
      'tag: cria-t-il,',
      'speech: —car il faut attendre.',
    ]);
  });

  it.each([
    ['es', '«¿Vienes?», preguntó Ana. «No lo sé —respondió—, mañana veremos», dijo Juan.'],
    ['fr', '« Viens-tu ? » demanda Ana. « Je ne sais pas, répondit-il, nous verrons », dit Juan.'],
  ])('%s: the closing tag of a cut quotation beats the tag before it', (lang, line) => {
    const index = buildNameIndex(roster, conventionsFor(lang)!);
    const spans = spansOf(parseChapterStructure(line, index));
    expect(spans.filter((s) => s.kind === 'speech').map((s) => s.speaker?.characterId)).toEqual([
      'ana',
      'juan',
      'juan',
    ]);
  });

  it('what an earlier tag gives the first piece holds for the whole line', () => {
    const index = buildNameIndex(roster, conventionsFor('es')!);
    const line = 'Ana contestó: «Vale,—preguntó—. ¿Vienes?»';
    const spans = spansOf(parseChapterStructure(line, index));
    expect(spans.filter((s) => s.kind === 'speech').map((s) => s.speaker?.characterId)).toEqual([
      'ana',
      'ana',
    ]);
  });

  it('a piece that a tag named keeps its own name within one turn', () => {
    const index = buildNameIndex(roster, conventionsFor('es')!);
    const spans = spansOf(parseChapterStructure('—No,—dijo Ana—, nunca,—gritó Juan.', index));
    expect(spans.filter((s) => s.kind === 'speech').map((s) => s.speaker?.characterId)).toEqual([
      'ana',
      'juan',
    ]);
  });

  it('leaves other dash languages alone', () => {
    const line = '— Да —сказал Антон—. Нет.';
    expect(spansOf(parseChapterStructure(line, idx)).map((s) => s.kind)).toEqual(['speech']);
  });
});

/* #6491 — a tag that ends in a colon names the speaker of the words AFTER it. Chinese
   names the speaker first (`X道：“…”`), so binding the tag backwards handed every line
   to the person who speaks next. Sentences here are invented. */
describe('parser — a Chinese tag ending in a colon introduces the next speech (#6491)', () => {
  const zhIdx = buildNameIndex(
    [{ id: 'wang', name: '王明' }, { id: 'li', name: '李华' }],
    conventionsFor('zh')!,
  );
  const speakersIn = (body: string, index = zhIdx) =>
    spansOf(parseChapterStructure(body, index))
      .filter((s) => s.kind === 'speech')
      .map((s) => s.speaker?.characterId);

  it('gives each of two colon tags in one paragraph the speech after it', () => {
    expect(speakersIn('王明说道：“你来了。”李华答道：“我来了。”')).toEqual(['wang', 'li']);
  });

  it('does not give a colon tag the speech of the person before', () => {
    expect(speakersIn('“你来了。”李华答道：“我来了。”')).toEqual([undefined, 'li']);
  });

  it('keeps a tag without a colon between two speeches on both', () => {
    expect(speakersIn('“你来了，”王明说道，“坐吧。”')).toEqual(['wang', 'wang']);
  });

  it('records a pronoun from a colon tag on the speech after it only', () => {
    const speech = spansOf(parseChapterStructure('“你来了。”她答道：“我来了。”', zhIdx)).filter(
      (s) => s.kind === 'speech',
    );
    expect(speech.map((s) => (s as { pendingPronoun?: string }).pendingPronoun)).toEqual([
      undefined,
      'female',
    ]);
  });

  it('reads the ASCII colon the same way', () => {
    expect(speakersIn('王明说道:“你来了。”李华答道:“我来了。”')).toEqual(['wang', 'li']);
  });

  it('keeps the introduced speech when a beat about another person follows it', () => {
    expect(speakersIn('王明说道：“好。”李华点头。')).toEqual(['wang']);
  });

  it('never gives a colon tag the speech before it when nothing follows', () => {
    expect(speakersIn('“你来了。”李华又道：\n“嗯。”')).toEqual([undefined, undefined]);
  });

  it('takes the name from the clause before the colon', () => {
    expect(speakersIn('李华点了点头，王明说道：“好。”')).toEqual(['wang']);
    expect(speakersIn('王明看着窗外，李华低声说道：“好。”')).toEqual(['li']);
  });

  it('leaves the speech unnamed when that clause names nobody', () => {
    expect(speakersIn('李华点了点头，接着说道：“好。”')).toEqual([undefined]);
  });

  it.each(['王明对李华说道：“好。”', '王明看着李华道：“好。”'])(
    'does not take the person addressed for the speaker: %s',
    (body) => {
      expect(speakersIn(body)).toEqual(['wang']);
    },
  );

  it.each(['对李华说道：“好。”', '他对她说道：“好。”'])(
    'names nobody from an addressee alone: %s',
    (body) => {
      expect(speakersIn(body)).toEqual([undefined]);
    },
  );

  it('records no pronoun from the person addressed', () => {
    const [speech] = spansOf(parseChapterStructure('对她说道：“好。”', zhIdx)).filter(
      (s) => s.kind === 'speech',
    );
    expect(speech).not.toHaveProperty('pendingPronoun');
  });

  it.each([
    '对', '對', '向', '朝', '冲', '衝', '跟', '给', '給', '问', '問', '看着', '看著', '望着', '望著',
    '对着', '對著', '冲着', '衝著', '朝着', '朝著', '向着', '向著', '告诉', '告訴', '指着', '指著',
    '盯着', '盯著', '瞪着', '瞪著', '谓', '謂', '指', '奏', '谕', '諭',
  ])('does not take the name behind %s for the speaker', (marker) => {
    expect(speakersIn(`他${marker}李华说道：“好。”`)).toEqual([undefined]);
  });

  it.each(['。', '！', '？', '…', '，', '；', '.', ',', '!', '?', ';', '—'])(
    'reads only the clause behind %s',
    (mark) => {
      expect(speakersIn(`李华点头${mark}王明说道：“好。”`)).toEqual(['wang']);
    },
  );

  it.each(['、', '和', '与', '與', '跟', '及'])(
    'passes over a whole list of addressed people joined by %s',
    (joiner) => {
      expect(speakersIn(`他对王明${joiner}李华说道：“好。”`)).toEqual([undefined]);
    },
  );

  it('reads 指 only where it stands right in front of the name', () => {
    expect(speakersIn('王明指挥众人说道：“好。”')).toEqual(['wang']);
    expect(speakersIn('王明动了动手指，李华说道：“好。”')).toEqual(['li']);
  });

  it('passes over the third of a list of addressed people', () => {
    const three = buildNameIndex(
      [{ id: 'wang', name: '王明' }, { id: 'li', name: '李华' }, { id: 'zhao', name: '赵云' }],
      conventionsFor('zh')!,
    );
    expect(speakersIn('他对王明、李华、赵云说道：“好。”', three)).toEqual([undefined]);
  });

  it('takes a clause that opens with a joining word to name the person spoken to', () => {
    expect(speakersIn('和李华说道：“好。”')).toEqual([undefined]);
  });

  it('takes the name that stands first, not the first of the roster', () => {
    expect(speakersIn('李华、王明说道：“好。”')).toEqual(['li']);
  });

  it('takes the longer of two names that start at the same place', () => {
    const longer = buildNameIndex(
      [{ id: 'wang', name: '王明' }, { id: 'mingming', name: '王明明' }],
      conventionsFor('zh')!,
    );
    expect(speakersIn('王明明说道：“好。”', longer)).toEqual(['mingming']);
  });

  it('reads the half-width comma as joining the speech to the tag', () => {
    expect(speakersIn('“走吧,”王明说道:“好。”')).toEqual(['wang', 'wang']);
  });

  it('reads the clause in front of a mark that stands before the colon', () => {
    expect(speakersIn('王明说道……：“好。”')).toEqual(['wang']);
  });

  it('records no pronoun from the speaker spoken to as 我', () => {
    const [speech] = spansOf(parseChapterStructure('对我说道：“好。”', zhIdx)).filter(
      (s) => s.kind === 'speech',
    );
    expect(speech).not.toHaveProperty('pendingPronoun');
  });

  it('keeps a list of addressed people in one clause', () => {
    expect(speakersIn('王明对赵云、李华说道：“好。”')).toEqual(['wang']);
  });

  it('takes the first of two listed speakers', () => {
    expect(speakersIn('王明、李华说道：“好。”')).toEqual(['wang']);
  });

  it('passes over a name inside the name of the person addressed', () => {
    const nested = buildNameIndex(
      [{ id: 'xiaoming', name: '王小明', aliases: ['小明'] }],
      conventionsFor('zh')!,
    );
    expect(speakersIn('他对王小明说道：“好。”', nested)).toEqual([undefined]);
  });

  it('leaves a trailing English tag on the speech before it', () => {
    const en = buildNameIndex([{ id: 'tom', name: 'Tom' }], conventionsFor('en')!);
    expect(speakersIn('“Stop,” said Tom.', en)).toEqual(['tom']);
  });
});

describe('parser — a speech verb counts only at the start of a word (#6681)', () => {
  const speakersIn = (lang: string, body: string, name: string) =>
    spansOf(
      parseChapterStructure(body, buildNameIndex([{ id: 'x', name }], conventionsFor(lang)!)),
    )
      .filter((s) => s.kind === 'speech')
      .map((s) => s.speaker?.characterId);

  it('does not read "ask" in basket or "add" in ladder as a speech verb', () => {
    const gap = (g: string) => speakersIn('en', `"Come in." ${g} "It is cold."`, 'Alice');
    expect(gap('The basket and the ladder stood by Alice.')).toEqual([undefined, undefined]);
    expect(gap('Alice asked.')).toContain('x');
  });

  it('does not read 知道 as 道, and keeps the rest of the gap', () => {
    const gap = (g: string) => speakersIn('zh', `“进来。”${g}“很冷。”`, '王明');
    expect(gap('王明知道。')).toEqual([undefined, undefined]);
    expect(gap('王明说道。')).toContain('x');
    expect(gap('王明知道了，问。')).toContain('x');
  });

  it('does not name anybody from an accidental hit inside a word (es, de)', () => {
    expect(speakersIn('es', '«Entra». Ana encontró la llave. «Hace frío».', 'Ana')).toEqual([
      undefined,
      undefined,
    ]);
    expect(speakersIn('de', '„Komm rein.“ Anna versagte. „Es ist kalt.“', 'Anna')).toEqual([
      undefined,
      undefined,
    ]);
    expect(speakersIn('de', '„Komm rein“, hatte Anna gesagt.', 'Anna')).toEqual(['x']);
  });

  it('still reads "s\u2019écria", where the accent stands before "cri" (fr)', () => {
    expect(speakersIn('fr', '«Le voleur!» s’écria Paul.', 'Paul')).toEqual(['x']);
    expect(speakersIn('fr', '«Le voleur!» s’écrièrent les amis de Paul.', 'Paul')).toEqual(['x']);
  });

  it.each([
    ['林小小说：“进来。”', '林小小'],
    ['“进来。”林小小说。', '林小小'],
    ['顾行知道：“进来。”', '顾行知'],
  ])('does not cut a word across the end of a cast name (zh): %s', (body, name) => {
    const idx = buildNameIndex([{ id: 'x', name }], conventionsFor('zh')!);
    const speakers = spansOf(parseChapterStructure(body, idx))
      .filter((s) => s.kind === 'speech')
      .map((s) => s.speaker?.characterId);
    expect(speakers).toEqual(['x']);
  });

  it.each([
    ['林小小知道。', '林小小'],
    ['顾行知看着小说。', '顾行知'],
  ])('still cuts the word where it stands behind the name (zh): %s', (gap, name) => {
    const idx = buildNameIndex([{ id: 'x', name }], conventionsFor('zh')!);
    const speakers = spansOf(parseChapterStructure(`“进来。”${gap}“很冷。”`, idx))
      .filter((s) => s.kind === 'speech')
      .map((s) => s.speaker);
    expect(speakers).toEqual([undefined, undefined]);
  });

  it('cuts 小说 at the start of a text, though a longer cast name starts with it (zh)', () => {
    const idx = buildNameIndex([{ id: 'x', name: '小说家' }], conventionsFor('zh')!);
    const speakers = spansOf(parseChapterStructure('“进来。”小说家走了。', idx))
      .filter((s) => s.kind === 'speech')
      .map((s) => s.speaker);
    expect(speakers).toEqual([undefined]);
  });

  it('leaves the Russian substring test alone, where verbs take a prefix', () => {
    expect(speakersIn('ru', '«Войди», — проговорил Антон. «Холодно».', 'Антон')).toEqual(['x', 'x']);
  });

  it.each(['—asked Alice.', '”asked Alice.', '’asked Alice.'])(
    'counts a verb directly behind a mark: %s',
    (tag) => {
      expect(speakersIn('en', `"Come in." ${tag} "It is cold."`, 'Alice')).toContain('x');
    },
  );
});

describe('parser — verbs that hold a stem later in the word (#6681)', () => {
  const speech = (lang: string, body: string, name: string) =>
    spansOf(
      parseChapterStructure(body, buildNameIndex([{ id: 'x', name }], conventionsFor(lang)!)),
    ).filter((s) => s.kind === 'speech');
  const rows = (lang: string, forms: string) => forms.split(' ').map((form) => [lang, form]);
  const BODY: Record<string, [name: string, body: (form: string) => string]> = {
    en: ['Alice', (form) => `"Come in," Alice ${form}.`],
    de: ['Anna', (form) => `„Komm rein“, wie Anna ${form}.`],
    es: ['Ana', (form) => `«¡Entra!» ${form} Ana.`],
    fr: ['Paul', (form) => `«Entre !» ${form} Paul.`],
  };

  it.each([
    ...rows('en', 'recalled disagreed disagrees forewarned gainsaid gainsays decried'),
    ...rows(
      'de',
      'geantwortet beantwortete geflüstert zuflüsterte zugeflüstert einflüsterte eingeflüstert ' +
        'zurückflüsterte zurückgeflüstert gemurmelt zumurmelte zugemurmelt gestammelt gemeint ' +
        'geäußert gequietscht gegrollt geheult aufheulte zusagte zugesagt absagte abgesagt untersagte ' +
        'nachfragte nachgefragt anfragte angefragt befragte zurückfragte zurückgefragt weiterfragte ' +
        'dazwischenfragte zurief ausrief anrief entgegenrief dazwischenrief nachrief hinterherrief ' +
        'hinzurief zurückrief herbeirief widerrief aufrief zuruft ausruft anruft entgegenruft ' +
        'dazwischenruft nachruft hinterherruft hinzuruft zurückruft herbeiruft widerruft aufruft',
    ),
    ...rows(
      'de',
      'genickt zunickte zugenickt gelächelt anlächelte angelächelt zulächelte zugelächelt ' +
        'zurücklächelte geseufzt aufseufzte aufgeseufzt gerunzelt gelacht auflachte aufgelacht ' +
        'loslachte losgelacht anlachte angelacht auslachte ausgelacht gezuckt achselzuckte schulterzuckte',
    ),
    ...rows(
      'es',
      'maldijo predijo bendijo contradijo repreguntó reafirmó lamentó lamentaba lamentaron ' +
        'argumentó argumentaba argumentaron sonríe sonrío',
    ),
    ...rows('fr', 'redit contredit prédit rajouta relança redemanda récria réaffirma rassura'),
    ...rows(
      'de',
      'gsagt gmeint gfragt hinaufrief hinüberrief hineinrief herausrief heraufrief zusammenrief ' +
        'ansagte aussagte weissagte wahrsagte voraussagte nachsagte vorsagte hersagte aufsagte ' +
        'hinsagte ausgesagt nachgesagt vorausgesagt geweissagt wahrgesagt hergesagt hingesagt ' +
        'aufgesagt vorgesagt ausfragte abgefragt herumgefragt erfragte hineinflüsterte ' +
        'hineingeflüstert umflüsterte hineinmurmelte nachmurmelte heraussagte vorhersagte besagt',
    ),
    ...rows(
      'es',
      'diría juraría rogaría negaría explicaría confesaría aconsejaría protestaría prometería ' +
        'llamaría hablaría refería profería sugería inquiría complementó desmentir desmentía ' +
        'lamenta lamentan lamentar lamentes lamentando lamentándose lamentase lamentaría ' +
        'argumenta argumentan argumentar argumentando lamentado reiría sonreiría',
    ),
    ...rows(
      'fr',
      'escria respondit repondit prétendit renchérit surenchérit enchérit rassurait rassure',
    ),
  ])('%s: %s names the speaker', (lang, form) => {
    const [name, body] = BODY[lang];
    expect(speech(lang, body(form), name).map((s) => s.speaker?.characterId)).toEqual(['x']);
  });

  it.each([
    ['es', '—¿Qué quieres? —argumentó Ana. —Nada.', 'Ana'],
    ['fr', '— Que veux-tu ? — rajouta Paul. — Rien.', 'Paul'],
    ['es', '—¿Vamos? —sugería Ana. —No.', 'Ana'],
    ['fr', '— C’est vrai ! — renchérit Paul. — Et alors ?', 'Paul'],
  ])('cuts a line around the tag again (%s)', (lang, body, name) => {
    expect(speech(lang, body, name).map((s) => s.speaker?.characterId)).toEqual(['x', 'x']);
  });

  it('does not count "gemein" or Gemeinde for "gemeint" (de)', () => {
    const body = '„Komm rein.“ Anna und die Gemeinde waren gemein. „Es ist kalt.“';
    expect(speech('de', body, 'Anna').map((s) => s.speaker)).toEqual([undefined, undefined]);
  });

  it.each(['Una escena lamentable para Ana.', 'El argumento de Ana.'])(
    'does not count an ordinary word that a whole-word stem opens (es): %s',
    (gap) => {
      const body = `«¡Entra!» ${gap} «Hace frío.»`;
      expect(speech('es', body, 'Ana').map((s) => s.speaker)).toEqual([undefined, undefined]);
    },
  );

  it('does not count "rassurant" for "rassura" (fr)', () => {
    const body = '«Entre !» Paul eut un sourire rassurant. «Il fait froid.»';
    expect(speech('fr', body, 'Paul').map((s) => s.speaker)).toEqual([undefined, undefined]);
  });

  it('does not name anybody from "perdit", which holds "dit" (fr)', () => {
    const body = '«Entre». Anne perdit la clé. «Il fait froid».';
    expect(speech('fr', body, 'Anne').map((s) => s.speaker)).toEqual([undefined, undefined]);
  });
});

describe('parser — a German verb added for the start of a word takes the first name (#6681)', () => {
  const speakers = (lang: string, body: string, names: string[]) =>
    spansOf(
      parseChapterStructure(
        body,
        buildNameIndex(
          names.map((n) => ({ id: n.toLowerCase(), name: n })),
          conventionsFor(lang)!,
        ),
      ),
    )
      .filter((s) => s.kind === 'speech')
      .map((s) => s.speaker?.characterId);

  it.each([
    ['„Komm rein“, hatte Anna zu Tom gesagt.', 'anna'],
    ['Anna hatte Tom gefragt: „Kommst du?“', 'anna'],
    ['„Kommst du?“, hatte Tom Anna gefragt.', 'tom'],
    ['Als Anna Tom zurief: „Lauf!“', 'anna'],
    ['„Komm“, hatte Anna Tom zugeflüstert.', 'anna'],
    ['„Komm“, hatte Anna mit einem Blick auf Tom gemeint.', 'anna'],
    ['Anna hatte Tom angelächelt. „Komm.“', 'anna'],
  ])('de: %s', (body, id) => {
    expect(speakers('de', body, ['Anna', 'Tom'])).toEqual([id]);
  });

  it('keeps the nearest name for a verb that was listed before', () => {
    expect(speakers('de', '„Komm“, als Anna bei Tom war, sagt Tom.', ['Anna', 'Tom'])).toEqual([
      'tom',
    ]);
    expect(speakers('de', '„Komm“, Anna und Tom sagt.', ['Anna', 'Tom'])).toEqual(['tom']);
  });

  it.each([
    '«Entra.» Nadie diría que Ana estaba triste.',
    '«Entra.» Ana se refería a Luis.',
  ])('es: a conditional or -ría form is a weak tag, as before: %s', (body) => {
    const idx = buildNameIndex([{ id: 'ana', name: 'Ana' }], conventionsFor('es')!);
    const [speech] = spansOf(parseChapterStructure(body, idx)).filter((s) => s.kind === 'speech');
    expect(speech.speaker).toMatchObject({ characterId: 'ana', strength: 'weak' });
  });
});

describe('parser — traditional Chinese speech and beat verbs (#6700)', () => {
  const idx = buildNameIndex([{ id: 'wang', name: '王明' }], conventionsFor('zh')!);
  const speakers = (body: string) =>
    spansOf(parseChapterStructure(body, idx))
      .filter((s) => s.kind === 'speech')
      .map((s) => s.speaker?.characterId);
  const VERBS = ['說', '問', '回答說', '說道', '問道', '低語', '點頭', '皺眉', '嘆', '歎'];

  it.each(VERBS.flatMap((v) => [
    `王明${v}：「進來。」`,
    `王明${v}：“進來。”`,
    `王明${v}："進來。"`,
    `「進來。」王明${v}。`,
  ]))('names the speaker: %s', (body) => {
    expect(speakers(body)).toEqual(['wang']);
  });

  it.each(['小說', '难道', '難道', '小说'])('%s is no speech verb', (word) => {
    expect(speakers(`「進來。」王明的${word}。`)).toEqual([undefined]);
  });
});

describe('parser — Chinese words that are no speech tag (#6720)', () => {
  const idx = buildNameIndex(
    [{ id: 'wang', name: '王明' }, { id: 'li', name: '李华' }, { id: 'gong', name: '宫人' }],
    conventionsFor('zh')!,
  );
  const speech = (body: string) =>
    spansOf(parseChapterStructure(body, idx))
      .filter((s) => s.kind === 'speech')
      .map((s) => s.speaker?.characterId);

  it.each(['却说', '卻說', '话说', '話說', '且说', '且說'])(
    'a storyteller opener is no speech verb: %s',
    (opener) => {
      expect(speech(`「進來。」${opener}王明回家。`)).toEqual([undefined]);
      expect(speech(`　　${opener}王明回家。「進來。」`)).toEqual([undefined]);
      expect(speech(`「進來。」王明走了。${opener}李华回家。`)).toEqual([undefined]);
    },
  );
  it.each(['王明把话说完。', '王明而且说。'])('still reads the verb inside a sentence: %s', (tag) => {
    expect(speech(`「進來。」${tag}`)).toEqual(['wang']);
  });

  it.each(['问左右宫人', '問左右宮人', '问了身边宫人', '对旁边的宫人'])(
    'does not name the person asked: %s',
    (tag) => {
      expect(speech(`${tag.replace('宮', '宫')}：「進來。」`)).toEqual([undefined]);
    },
  );
  it('names the asker in front of the person asked', () => {
    expect(speech('王明问左右宫人：「進來。」')).toEqual(['wang']);
  });

  it.each([
    '王明看着「报仇」两个大字。',
    '王明上了公司船“芦洲”号。',
    '王明讲起『兀』字来。',
  ])('a quoted term in narration is not speech: %s', (body) => {
    expect(speech(body)).toEqual([]);
  });
  it.each(['王明口稱「娘娘」。', '王明贊唱「謝恩」。', '王明喊「救命」就跑。', '王明道：「好」', '「好。」王明点头。', '王明听见「救命！」两字。'])(
    'keeps a spoken line: %s',
    (body) => {
      expect(speech(body)).toHaveLength(1);
    },
  );
});

describe('parser — a tag ending in a colon keeps its speaker beside a storyteller opener (#6720)', () => {
  const idx = buildNameIndex([{ id: 'xun', name: '荀攸' }], conventionsFor('zh')!);
  it('names the one in front of the colon', () => {
    const [s] = spansOf(parseChapterStructure('却说箭已收齐。荀攸进计曰：「可也。」', idx)).filter(
      (x) => x.kind === 'speech',
    );
    expect(s.speaker?.characterId).toBe('xun');
  });
});

describe('parser — review pass 1 of #6720', () => {
  const read = (lang: string, cast: string[], body: string) =>
    spansOf(
      parseChapterStructure(
        body,
        buildNameIndex(cast.map((c) => ({ id: c, name: c })), conventionsFor(lang)!),
      ),
    ).filter((s) => s.kind === 'speech');

  it.each([
    ['en', ['Tom', 'Duke of Marlow'], 'Tom looked up, and the Duke of Marlow said, “Go.”', 'Duke of Marlow'],
    ['en', ['Tom', 'Joan of Arden'], 'Tom sat down and Joan of Arden said, “Go.”', 'Joan of Arden'],
    ['de', ['Anna', 'Herr von Stein', 'Botho von Rheden'], 'Anna setzte sich, und Herr von Stein sagte: „Komm.“', 'Herr von Stein'],
    ['zh', ['王明'], '“我……”王明张了张嘴，却说不出话来。', '王明'],
    ['zh', ['王明'], '“你先走。”话说完，王明转过身去。', '王明'],
    ['zh', ['王明'], '“走吧。”王明声音很低，话说得很慢。', '王明'],
    ['zh', ['王明'], '王明低头，却说“不必”。', '王明'],
    ['fr', ['L’abbé Faro'], '« Non », dit l’abbé Pierre.', 'nobody'],
    ['fr', ['L\'oncle Jean'], '« Non », dit l’oncle Pierre.', 'nobody'],
    ['fr', ['L\'homme au chapeau', 'Homme'], '« Non », dit l’homme.', 'Homme'],
    ['fr', ['L’abbé Faro'], '« Non », dit l’abbé.', 'L’abbé Faro'],
    ['en', ['Alice', 'Tom'], 'Alice looked at Tom who said, “Go.”', 'Tom'],
    ['en', ['Alice', 'Tom'], 'Alice looked at Tom, whose voice said, “Go.”', 'Tom'],
    ['en', ['Alice', 'Tom'], 'Alice listened to Tom saying, “Go.”', 'Tom'],
    ['en', ['Alice', 'Tom'], 'As Alice watched, the voice of Tom said, “Go.”', 'Tom'],
    ['de', ['Anna', 'Tom'], 'Als Anna zu Tom kam, sagte er: „Komm.“', 'Tom'],
    ['de', ['Anna', 'Tom'], 'Als Tom an Anna vorbeiging, sagte sie: „Komm.“', 'Anna'],
    ['fr', ['Madame Roche'], '« Non », dit Mme Pierre.', 'nobody'],
    ['fr', ['Madame Roche'], '« Non », dit Mlle Pierre.', 'nobody'],
    ['de', ['Frau Stein'], '„Nein“, sagte Frau von Holz.', 'Frau Stein'],
    ['en', ['Duke of Marlow'], '“No,” said the Duke of Dale.', 'nobody'],
    ['en', ['Duke of Marlow'], '“No,” said the Duke of Marlow.', 'Duke of Marlow'],
    ['de', ['Frau Stein'], 'Frau Steins Stimme sagte: „Komm.“', 'Frau Stein'],
    ['zh', ['王明'], '刚才提问的王明说：「好。」', '王明'],
    ['zh', ['王明'], '站在那个方向的王明道：「好。」', '王明'],
  ])('%s %j %s', (lang, cast, body, want) => {
    const got = read(lang, cast, body).map((s) => s.speaker?.characterId ?? 'nobody');
    expect(got).toEqual([want]);
  });

  it.each([
    '王明应了声“是”。',
    '王明骂了句“混蛋”。',
    '王明回了句“不用了”。',
    '王明大吼“快跑”就冲了出去。',
    '王明“嗯”了一声，转身走了。',
    '王明應了聲“是”。',
    '王明罵了一句“混蛋”。',
    '王明喝了声“站住”。',
    '王明嚷着“我不去”跑开了。',
    '他嘀咕了一句“麻烦”。',
    '王明嘟囔着“又来了”。',
    '李华惊呼一声“小心”。',
    '王明哼了声“无聊”。',
    '王明啐了一口“呸”。',
    '李华脱口而出“不行”。',
    '王明憋出一句“对不起”。',
    '他丢下一句“走了”。',
    '王明甩下一个“滚”字。',
    '王明只回了个“哦”字。',
    '王明从牙缝里挤出一个“好”字。',
    '他吐出两个字“没门”。',
    '王明蹦出个“不”字。',
    '大家齐声叫好“再来”。',
    '王明轻轻唤了声“妈”。',
    '李华冷笑一声“随你”。',
    '王明插嘴“我也去”。',
    '他小声嘀咕“真的吗”。',
    '王明扯着嗓子喊“救命”。',
    '王明点了点头“行”。',
    '李华摆摆手“算了”。',
    '他只是“呵呵”两声。',
    '王明连连称“是”。',
    '王明直呼“过瘾”。',
    '电话那头传来一声“喂”。',
    '王明张口就是“没钱”。',
    '李华低声道了句“谢谢”。',
    '王明抢着说“我来”。',
    '他头也不回地扔出一句“随便”。',
    '王明拍着胸脯保证“没事”。',
    '妈妈催他“快点”。',
    '王明打招呼“早啊”。',
    '王明恭恭敬敬地叫了一声“师父”。',
    '王明忍不住“啊”了一声。',
    '他摇着头连说“不不不”。',
    '王明朝她使劲喊了几声“回来”。',
    '王明脱口一个“不”字。',
    '王明半天憋出个“行”字。',
    '王明撂下个“滚”字就走。',
  ])('a short quoted piece stays speech: %s', (body) => {
    expect(read('zh', ['王明', '李华'], body)).toHaveLength(1);
  });

  it.each([
    '王明看着「报仇」两个大字。',
    '他盯着那个“忍”字看了很久。',
    '墙上贴着一个“福”字。',
    '王明上了公司船“芦洲”号。',
    '门口挂着一块匾“积善堂”。',
    '手机屏幕上写着“没电”。',
    '大家管他名曰“老狐狸”。',
  ])('a term stays narration: %s', (body) => {
    expect(read('zh', ['王明'], body)).toHaveLength(0);
  });
});

describe('parser — review pass 2 of #6720', () => {
  const read = (lang: string, cast: string[], body: string) => {
    const idx = buildNameIndex(cast.map((c) => ({ id: c, name: c })), conventionsFor(lang)!);
    return spansOf(parseChapterStructure(body, idx))
      .filter((s) => s.kind === 'speech')
      .map((s) => s.speaker?.characterId ?? 'nobody');
  };

  it.each([
    'When Alice curtsied to the Queen, Tom said, “Go.”',
    'After Alice had left with the doctor, Tom said, “Go.”',
    'When she sat with the doctor, Tom said, “Go.”',
    'That was what Alice had dreamed of, Tom said. “It was sad.”',
    'When Alice looked at Tom, Tom said, “Go.”',
    'Alice turned to the Doctor. Tom said, “Go.”',
  ])('punctuation ends a phrase: %s', (body) => {
    expect(read('en', ['Alice', 'Tom'], body)).toEqual(['Tom']);
  });

  it.each([
    'Anna stand auf, Tom fragte: „Wohin?“',
    'Anna machte die Tür zu, Tom sagte: „Komm.“',
    'Anna hörte zu; Tom sagte: „Komm.“',
    'Als Anna ging, stand Tom auf und sagte: „Komm.“',
    'Als Anna kam, erhob sich Tom und sagte: „Komm.“',
  ])('punctuation ends a phrase: %s', (body) => {
    expect(read('de', ['Anna', 'Tom'], body)).toEqual(['Tom']);
  });

  it('keeps the subject past a word with a preposition', () => {
    const body = 'After a word with the doctor, Alice turned to Tom and said, “Go.”';
    expect(read('en', ['Alice', 'Tom'], body)).toEqual(['Alice']);
  });

  it.each(
    [
      '话说出口，王明就后悔了。',
      '话说了一半，王明停住了。',
      '话说出来，王明自己也愣住了。',
      '话说一半，王明又咽了回去。',
      '话说罢，王明拂袖而去。',
      '话说清楚了，王明松了口气。',
      '话说重了，王明有些不安。',
      '话说着，王明站了起来。',
      '話說出口，王明就後悔了。',
      '王明低下头。话说出口，他就后悔了。',
    ].map((tag) => `“我去。”${tag}`),
  )('`话说` before anything but a name keeps its verb: %s', (body) => {
    expect(read('zh', ['王明'], body)).toEqual(['王明']);
  });

  it.each([
    '王明艰难地发出“救命”两个字。',
    '王明清清楚楚地讲了“不去”两个字。',
    '王明低声重复“不要”两个字。',
    '王明从喉咙里溢出一个“嗯”字。',
    '王明送了他一个“滚”字，转身就走。',
    '王明瞧也不瞧，赏了他一个“滚”字。',
    '王明写完信，长叹一个“滚”字。',
    '王明的回答是“好”一个字。',
    '王明嘴上只有“好好好”三个字。',
    '王明在台上只有“谢谢”二字。',
    '王明有“岂敢”之语。',
  ])('a counted word stays speech: %s', (body) => {
    expect(read('zh', ['王明'], body)).toHaveLength(1);
  });

  it.each([
    '石碑上刻着“禁地”两个字。',
    '王明在墙上写了一个“拆”字。',
    '王明提笔写下“宁静”二字。',
    '他认得那个“王”字。',
    '楼上悬着金字一匾“习礼楼”三个大字。',
    '王明又看了批文，有“遵例保举”字样。',
    '纸上只有“速归”二字。',
  ])('a written word stays narration: %s', (body) => {
    expect(read('zh', ['王明'], body)).toHaveLength(0);
  });

  it.each([
    ['en', 'King Philip', '“Go,” said the King of Spain.'],
    ['en', 'Bishop Grantly', '“Go,” said the Bishop of Durham.'],
    ['de', 'König Friedrich', '„Nein“, sagte der König von Preußen.'],
    ['fr', 'Reine Margot', '« Non », dit la reine de France.'],
    ['de', 'Graf von Holm', '„Nein“, sagte Graf von Holm.'],
  ])('%s: a place behind a title is no surname, %s', (lang, holder, body) => {
    expect(read(lang, [holder, 'Tom'], body)).toEqual([holder]);
  });
});

describe('parser — review pass 3 of #6720', () => {
  const read = (lang: string, cast: Array<string | string[]>, body: string) => {
    const idx = buildNameIndex(
      cast.map((c) => {
        const [name, ...aliases] = [c].flat();
        return { id: name, name, aliases };
      }),
      conventionsFor(lang)!,
    );
    return spansOf(parseChapterStructure(body, idx))
      .filter((s) => s.kind === 'speech')
      .map((s) => s.speaker?.characterId ?? 'nobody');
  };

  /* German takes a name other than the nearest only in `X sah Y an und …`. */
  it.each([
    ['Tom', 'Anna sah zu Tom. Er sagte: „Komm.“'],
    ['Tom', 'Anna wandte sich an Tom, doch er sagte nur: „Komm.“'],
    ['Tom', 'Anna sprach mit Tom, bis er sagte: „Komm.“'],
    ['Tom', 'Anna ging zu Tom. Der nickte und sagte: „Komm.“'],
    ['Tom', 'Anna sah zu Tom. Der Junge sagte: „Komm.“'],
    ['Anna', 'Tom sah zu Anna. Das Mädchen sagte: „Komm.“'],
    ['Tom', 'Ich wandte mich an Tom. Er sagte: „Komm.“'],
    ['Anna', 'Er ging mit Anna. Sie sagte: „Komm.“'],
    ['Tom', 'Anna setzte sich und dann stand Tom auf und sagte: „Komm.“'],
    ['Tom', 'Anna schwieg und da kam Tom und sagte: „Komm.“'],
    ['Anna', 'Anna sah Tom an und sagte: „Komm.“'],
    ['Anna', 'Anna blickte Tom an und fragte: „Wohin?“'],
  ])('de: %s for %s', (want, body) => {
    expect(read('de', ['Anna', 'Tom'], body)).toEqual([want]);
  });

  it.each([
    ['Kommissar Holm', ['Kommissar Holm', 'Anna'], '„Komm“, rief der Kommissar Anna zu.'],
    ['Hans Holm', [['Hans Holm', 'Vater'], 'Anna'], '„Komm“, flüsterte Vater Anna ins Ohr.'],
    ['Holz', ['Frau Stein', 'Holz'], '„Komm“, sagte Frau Holz.'],
  ] as const)('de: %s behind a title', (want, cast, body) => {
    expect(read('de', cast as never, body)).toEqual([want]);
  });

  it.each([
    'Alice had just sat down when in walked Tom and said, “Go.”',
    'Alice sat down and then in walked Tom and said, “Go.”',
  ])('en: a new clause has its own subject: %s', (body) => {
    expect(read('en', ['Alice', 'Tom'], body)).toEqual(['Tom']);
  });

  /* A cast name goes into a pattern (`storyOpeners`): none may throw. */
  const ODD = [
    ['王明', 'Wang Ming (the elder)'],
    ['李华', 'Lao Li (his father)', '[甲'],
    '???',
    '警察 (甲 组)',
    '警察 (乙 组)',
    '王五（父亲） ？？？',
    'A+B* {x',
    'Back\\ slash^$|',
  ];
  it.each(['zh', 'ja', 'en', 'de', 'es', 'fr', 'ru'])('%s: an odd cast name never throws', (lang) => {
    const bodies = ['“走吧。”王明说。', '“走。”话说王明回家。', '「行こう」と王明は言った。', '“Go,” said Wang (the elder).', '— Иди, — сказал Ван.'];
    for (const body of bodies) expect(() => read(lang, ODD, body)).not.toThrow();
  });
  it('still names the member beside odd names', () => {
    expect(read('zh', ODD, '“走吧。”王明说。')).toEqual(['王明']);
  });
});

describe('parser — a storyteller opener before a day or a full name (#6720)', () => {
  const idx = buildNameIndex(
    [
      { id: 'wang', name: '王明' },
      { id: 'dai', name: '黛玉' },
      { id: 'kong', name: '孔明' },
    ],
    conventionsFor('zh')!,
  );
  const speech = (body: string) =>
    spansOf(parseChapterStructure(body, idx))
      .filter((s) => s.kind === 'speech')
      .map((s) => s.speaker?.characterId);

  const OPENERS = ['却说', '卻說', '话说', '話說', '且说', '且說'];

  it.each([
    '“走。”话说这一日，王明回到家中。',
    '“走。”却说次日，王明回到家中。',
    '“走。”却说林黛玉回到家中。',
  ])('names nobody: %s', (body) => {
    expect(speech(body)).toEqual([undefined]);
  });

  it.each(
    OPENERS.flatMap((o) =>
      [
        '这一日', '這一日', '这日', '這日', '这一天', '這一天', '那一日', '那日', '那一天', '次日',
        '翌日', '次早', '次晨', '当夜', '當夜', '当晚', '當晚', '当下', '當下', '当日', '當日',
        '林黛玉', '那林黛玉', '这林黛玉', '這林黛玉', '诸葛孔明', '諸葛孔明',
      ].map((told) => `${o}${told}，王明回到家中。`),
    ),
  )('the opener is no verb: %s', (tag) => {
    expect(speech(`“走。”${tag}`)).toEqual([undefined]);
  });

  it('keeps the verb where there is no cast', () => {
    const none = buildNameIndex([], conventionsFor('zh')!);
    expect(hasStem('话说出口。', ['说'], none)).toBe(true);
    expect(hasStem('话说次日。', ['说'], none)).toBe(false);
  });

  it('keeps the real tag behind an opener', () => {
    expect(speech('却说次日，王明道：“走。”')).toEqual(['wang']);
    expect(speech('“走。”却说林黛玉道。')).toEqual(['dai']);
  });

  it.each([
    '话说出口，王明走了。',
    '话说重了，王明低头。',
    '话说完王明就走了。',
    '王明把话说这一遍。',
    '话说这么多，王明也累了。',
    '话说到这里，王明停住了。',
    '话说回来，王明还是走了。',
    '却说不出话来，王明低下头。',
    '且说且走，王明回了家。',
    '话说一日也说不完，王明摆了摆手。',
    '话说当时痛快，王明事后后悔了。',
    '却说是夜里丢的，王明只好认了。',
    '却说这日子没法过了，王明走了。',
    '却说当晚饭吃，王明把饼收了。',
    '却说当夜宵吃，王明把饼收了。',
    '话说当日记写下来，王明点了头。',
    '卻說當晚飯吃，王明把餅收了。',
    '話說當日記寫下來，王明走了。',
    '话说王家的事，王明闭口不提。',
    '话说谢王明一声就够了。',
    '话说许王明走，就让他走。',
    '话说和王明无关。',
    '话说过王明好几回了。',
    // Inside a sentence: the opener's condition is what keeps these.
    '王明却说次日再来。',
    '王明且说这一日的事。',
    '王明把话说林黛玉听。',
  ])('a real verb stays a verb: %s', (tag) => {
    expect(speech(`“走。”${tag}`)).toEqual(['wang']);
  });
});

describe('parser — a Chinese word that is only mentioned (#6720)', () => {
  const idx = buildNameIndex([{ id: 'wang', name: '王明' }], conventionsFor('zh')!);
  const speech = (body: string) =>
    spansOf(parseChapterStructure(body, idx))
      .filter((s) => s.kind === 'speech')
      .map((s) => s.speaker?.characterId ?? 'nobody');
  const marks = [['“', '”'], ['「', '」'], ['『', '』']];
  /* `X` stands for the quoted term, put into each kind of mark. */
  const inEveryMark = (rows: string[]) =>
    rows.flatMap((row) => marks.map(([o, c]) => row.replace('X', `${o}好${c}`)));

  it.each([
    '王明笑了，这“好人”二字用得妙。',
    '王明讲起『兀』字来。',
    '王明想起这「入德」二字。',
    '纸上只有“速归”二字。',
  ])('the sentences of the parent: %s', (body) => {
    expect(speech(body)).toEqual([]);
  });

  it.each(
    inEveryMark([
      ...['这', '這', '那', '此', '这个', '這個', '那个', '那個'].map((w) => `王明以为${w}X二字用得妙。`),
      ...['讲起', '講起', '想起', '记起', '記起', '忘了', '懂得', '不懂'].map((w) => `王明${w}X字来。`),
      '纸上只有X二字。',
      '紙上只有X二字。',
      '信里有X二字。',
      '信裏有X二字。',
      '碑上是X二字。',
      '牌上仍是X二字。',
      '封面上只有X二字。',
    ]),
  )('a sign in front of a `…字` makes it a term: %s', (body) => {
    expect(speech(body)).toEqual([]);
  });

  it.each(
    inEveryMark([
      ...[
        '发出', '發出', '迸出', '吐出', '挤出', '擠出', '蹦出', '喝出', '嚷', '吼', '念出', '唸出', '叫出',
      ].map((w) => `王明嘴里${w}这X一字。`),
      '王明想起旧事吐出那X字。',
      '王明忘了害怕大吼那X字。',
    ]),
  )('a sound let out in the same clause keeps it speech: %s', (body) => {
    expect(speech(body)).toHaveLength(1);
  });

  it.each([
    '王明发出“救命”两个字。',
    '王明发出这“救命”二字。',
    '王明嘴里迸出这“滚”一字。',
    '王明说这“好人”二字。',
    '王明說這「好人」二字。',
    '王明念出纸上“速归”二字。',
    '“好人。”这是王明。',
    '王明说，这“好人”二字。',
    '这“好人”二字，王明说得很重。',
    '王明道：这“好”一字。',
    '王明喊出那个“救命”二字。',
    '王明问起此“谁”字。',
    '王明笑道这“妙”字。',
    '王明笑了笑这“好”一字',
    '王明叹了口气吐了这“唉”一字。',
    '王明点头答了那个“好”字。',
    '王明皱眉忘了他那“滚”字，低声说了。',
    /* An old sign alone keeps the old reading of a beat verb. */
    '王明笑了，看着“好人”二字。',
    '王明笑了，石碑上刻着“禁地”两个字。',
    /* No new sign: `说起` holds a verb of saying, `讲` is no sign by itself. */
    '王明说起“好人”二字。',
    '王明讲“好人”二字。',
  ])('stays speech: %s', (body) => {
    expect(speech(body)).toHaveLength(1);
  });

  it.each([
    '王明点了点头。纸上只有“速归”二字。',
    '王明皱眉，想起这「入德」二字，叹了口气。',
  ])('a beat verb in another clause does not count beside a new sign: %s', (body) => {
    expect(speech(body)).toEqual([]);
  });

  /* #6824 — a pointing word in mid-clause shows nothing, and what is inside a door or a
     wall is heard. Simplified and traditional form of each sentence. */
  it.each([
    '王明回了他这“滚”一字。',
    '王明回了他這「滾」一字。',
    '王明甩下那个“滚”字就走。',
    '王明甩下那個「滾」字就走。',
    '王明朝他啐了那“呸”字。',
    '王明朝他啐了那「呸」字。',
    '王明衝他啐了那「呸」字。',
    '王明轻轻唤了此“妈”字。',
    '王明輕輕喚了此「媽」字。',
    '王明低声重复这“不要”二字。',
    '王明低聲重複這「不要」二字。',
    '王明只讲了这“不去”二字。',
    '王明只講了這「不去」二字。',
    '王明咬牙切齿地蹦了那“杀”字。',
    '王明咬牙切齒地蹦了那「殺」字。',
    '王明哭着求他那“别”字。',
    '王明哭著求他那「別」字。',
    '王明冲他骂了这“蠢”一字。',
    '王明衝他罵了這「蠢」一字。',
    '王明嘟囔着那“罢”字。',
    '王明嘟囔著那「罷」字。',
    '王明张口就是这“不”字。',
    '王明張口就是這「不」字。',
    '王明开口便是那「好」字。',
    '王明開口便是那「好」字。',
    '王明只回他这“休想”二字。',
    '王明只回他這「休想」二字。',
    '王明只得回了这“是”一字。',
    '王明只得回了這「是」一字。',
    '王明拖长了声音读了这“冤”字。',
    '王明拖長了聲音讀了這「冤」字。',
    '王明忘了身份，脱口那“滚”字。',
    '王明忘了身份，脫口那「滾」字。',
    '门里只有“救命”二字传出来。',
    '門裡只有「救命」二字傳出來。',
    '墙里是“快逃”二字，一声接一声。',
    '牆裡是「快逃」二字，一聲接一聲。',
    '屏幕里仍是“喂”一字。',
    '螢幕裡仍是「喂」一字。',
    '门里有“谁”字传来，王明一惊。',
    '門裏有「誰」字傳來，王明一驚。',
    /* Moved from the sign rows of #6816, which read them as terms. */
    ...inEveryMark(['门里只有X二字。', '門裡只有X二字。']),
  ])('a spoken word behind a pointing word or a door stays speech: %s', (body) => {
    expect(speech(body)).toHaveLength(1);
  });

  /* #6824 — spoken pieces near a sign. */
  it.each([
    '王明怒极，那“滚”字脱口而出。',
    '王明怒極，那「滾」字脫口而出。',
    '王明大怒，这“滚”字是吼出来的。',
    '王明大怒，這「滾」字是吼出來的。',
    '王明急了，那“滚”字是嚷的。',
    '王明急了，那「滾」字是嚷的。',
    '王明抬头，这“好”字说得干脆。',
    '王明抬頭，這「好」字說得乾脆。',
    '那“不”字，王明说得斩钉截铁。',
    '那「不」字，王明說得斬釘截鐵。',
    '王明只答了那“好”字。',
    '王明只答了那「好」字。',
    '他听见王明喊了此“娘”字。',
    '他聽見王明喊了此「娘」字。',
    '王明一口回绝，甩给他这“不”字。',
    '王明一口回絕，甩給他這「不」字。',
    '王明颤声挤出这“爹”字。',
    '王明顫聲擠出這「爹」字。',
    '门里有人叫出“救命”二字。',
    '門裡有人叫出「救命」二字。',
    '墙里只有王明喊“快逃”二字。',
    '牆裡只有王明喊「快逃」二字。',
  ])('a really spoken piece near a sign: %s', (body) => {
    expect(speech(body)).toHaveLength(1);
  });

  it.each([
    '王明看了半天，这“好人”二字用得妙。',
    '王明看了半天， 這「好人」二字用得妙。',
    '王明认为这“好人”二字用得妙。',
    '王明覺得這「好人」二字用得妙。',
    '王明觉得此“好人”二字用得妙。',
    '王明認為那個「好人」二字用得妙。',
    '封面里只有“速归”二字。',
    '紙裡只有「速歸」二字。',
    /* #6838 — a pointing word opening its clause: only a remark on the word itself. */
    '这“好人”二字用得妙。',
    '這「好人」二字用得妙。',
    '王明看了半天。那个“好”字用的是地方。',
    '王明看了半天。那個「好」字用的是地方。',
  ])('a sign that still makes a term: %s', (body) => {
    expect(speech(body)).toEqual([]);
  });

  /* #6838 — any wording may follow a pointing word, so opening a clause is no sign. */
  it.each([
    '王明急了，那“滚”字冲口而出。',
    '王明急了，那「滾」字衝口而出。',
    '王明大怒，那“滚”字出了口。',
    '王明大怒，那「滾」字出了口。',
    '王明张开嘴，这“不”字到底没忍住。',
    '王明張開嘴，這「不」字到底沒忍住。',
    '王明一拍桌子，那“好”字响得很。',
    '王明一拍桌子，那「好」字響得很。',
    '王明红着脸，那个“爱”字终于出了口。',
    '王明紅著臉，那個「愛」字終於出了口。',
    '那“滚”字，王明几乎是咆哮着甩出来的。',
    '那「滾」字，王明幾乎是咆哮著甩出來的。',
    '王明抬起头，此“仇”字一字一顿。',
    '王明抬起頭，此「仇」字一字一頓。',
    '王明深吸一口气，那“娶”字总算讲出了嘴。',
    '王明深吸一口氣，那「娶」字總算講出了嘴。',
    '王明脸一沉，这“滚”字掷地有声。',
    '王明臉一沉，這「滾」字擲地有聲。',
    '王明猛地站起，那“不”字几乎是砸过来的。',
    '王明猛地站起，那「不」字幾乎是砸過來的。',
    '王明拍案道。这“反”字一出，满座皆惊。',
    '王明拍案道。這「反」字一出，滿座皆驚。',
    '王明大喝一声：这“杀”字犹在耳边。',
    '王明大喝一聲：這「殺」字猶在耳邊。',
    '王明压低嗓子。那“逃”字只有李华听得见。',
    '王明壓低嗓子。那「逃」字只有李華聽得見。',
    '王明长叹一声，这“罢”字出口，泪也下来了。',
    '王明長嘆一聲，這「罷」字出口，淚也下來了。',
    '王明长叹一声；那个「罢」字拖得老长。',
    '王明長嘆一聲；那個「罷」字拖得老長。',
    '王明憋了半天；这“爱”字还是吐了出来。',
    '王明憋了半天；這「愛」字還是吐了出來。',
    '王明憋了半天！那“我”字刚出唇边，李华就打断了。',
    '王明憋了半天！那「我」字剛出唇邊，李華就打斷了。',
    '王明瞪着眼！这“呸”字啐得响亮。',
    '王明瞪著眼！這「呸」字啐得響亮。',
    '王明连声解释“误会”二字。',
    '王明連聲解釋「誤會」二字。',
    '王明支支吾吾，半晌才提起“借钱”二字。',
    '王明支支吾吾，半晌才提起「借錢」二字。',
    '王明终于忍不住提到“离婚”二字。',
    '王明終於忍不住提到「離婚」二字。',
    '王明忽然想起什么，对李华提起“报官”二字。',
    '王明忽然想起什麼，對李華提起「報官」二字。',
    /* Moved from the sign rows of #6816, which read them as terms. */
    ...inEveryMark(
      ['提起', '提到', '解释', '解釋'].map((w) => `王明${w}X字来。`),
    ),
    /* Moved from the beat-verb rows of #6816. */
    '这“好人”二字，王明笑了。',
  ])('a clause-opening pointing word or a word said aloud keeps it speech: %s', (body) => {
    expect(speech(body)).toHaveLength(1);
  });

  /* #6838 — more spoken pieces near a sign. */
  it.each([
    '王明气得直抖，这“贼”字骂得又脆又响。',
    '王明氣得直抖，這「賊」字罵得又脆又響。',
    '王明把心一横，那“嫁”字终于落了地。',
    '王明把心一橫，那「嫁」字終於落了地。',
    '王明舌头打结，这“饶”字半天才滚出来。',
    '王明舌頭打結，這「饒」字半天才滾出來。',
    '王明哽咽着提起“爹”一字。',
    '王明哽咽著提起「爹」一字。',
    '王明当着众人提到“退婚”二字。',
    '王明當著眾人提到「退婚」二字。',
    '王明结结巴巴地解释“冤枉”二字。',
    '王明結結巴巴地解釋「冤枉」二字。',
    '王明想起“娘”字脱口而出。',
    '王明想起「娘」字脫口而出。',
    '王明忘了“滚”字是吼出来的。',
    '王明忘了「滾」字是吼出來的。',
    '王明忘了规矩嚷“等等”二字。',
    '王明忘了規矩嚷「等等」二字。',
    '王明记起旧事叫出“阿福”二字。',
    '王明記起舊事叫出「阿福」二字。',
    '王明憋红了脸，此“娶”字重如千斤地落下。',
    '王明憋紅了臉，此「娶」字重如千斤地落下。',
  ])('a spoken piece near a sign stays speech: %s', (body) => {
    expect(speech(body)).toHaveLength(1);
  });

  /* #6854 — a voice comes from a wall, a gate, a waterfall or a screen. */
  it.each([
    '城墙上只有“放箭”二字传下来。',
    '城牆上只有「放箭」二字傳下來。',
    '城门上只有“开门”二字传下来。',
    '城門上只有「開門」二字傳下來。',
    '墙上有“救命”二字传来，王明一惊。',
    '牆上有「救命」二字傳來，王明一驚。',
    '墻上有「救命」二字傳來，王明一驚。',
    '城墙上是“杀”字震天。',
    '城牆上是「殺」字震天。',
    '瀑布上有“救命”二字飘下来。',
    '瀑布上有「救命」二字飄下來。',
    '门上仍是“开门”二字，一声比一声急。',
    '門上仍是「開門」二字，一聲比一聲急。',
    '屏幕上是“喂”一字，王明的声音很响。',
    '螢幕上是「喂」一字，王明的聲音很響。',
    /* Moved from the rows of #6816 and #6824, which read them as terms. */
    ...inEveryMark([
      '墙上有X二字。',
      '牆上有X二字。',
      '布上是X二字。',
      '屏幕上仍是X二字。',
      '螢幕上仍是X二字。',
    ]),
    '墙上只有“快逃”二字。',
  ])('a word shouted from a wall or a screen stays speech: %s', (body) => {
    expect(speech(body)).toHaveLength(1);
  });

  it.each([
    '王明甩下那个“滚”字用的是全身力气。',
    '王明甩下那個「滾」字用的是全身力氣。',
  ])('a pointing word after another verb is no remark on the word: %s', (body) => {
    expect(speech(body)).toHaveLength(1);
  });

  /* #6854 — spoken pieces near a thing one writes on. */
  it.each([
    '王明攥着信，嘴里只有“完了”二字。',
    '王明攥著信，嘴裡只有「完了」二字。',
    '王明指着纸上的名字喊出“冤枉”二字。',
    '王明指著紙上的名字喊出「冤枉」二字。',
    '王明躲在石碑后喊“救命”二字。',
    '王明躲在石碑後喊「救命」二字。',
    '招牌下只有“客官”二字喊个不停。',
    '招牌下只有「客官」二字喊個不停。',
    '纸门里有“谁”字传出来。',
    '紙門裡有「誰」字傳出來。',
    '石碑里有“救我”二字传出来。',
    '石碑裡有「救我」二字傳出來。',
    '王明看着封面，大叫“糟了”二字。',
    '王明看著封面，大叫「糟了」二字。',
    '王明把信一摔，这“滚”字是吼出来的。',
    '王明把信一摔，這「滾」字是吼出來的。',
  ])('a spoken piece near a writing surface: %s', (body) => {
    expect(speech(body)).toHaveLength(1);
  });
});

describe('parser — review of PR #6863', () => {
  const idx = buildNameIndex(
    [
      { id: 'wang', name: '王明' },
      { id: 'li', name: '李华', aliases: ['李華'] },
    ],
    conventionsFor('zh')!,
  );
  const speech = (body: string) =>
    spansOf(parseChapterStructure(body, idx))
      .filter((s) => s.kind === 'speech')
      .map((s) => s.speaker?.characterId ?? 'nobody');

  /* A mentioned word is read neither as a verb of saying nor as a name. */
  it.each([
    ['li', '“他死了。”李华说。她想起“王明”二字，心里一紧。'],
    ['li', '「他死了。」李華說。她想起「王明」二字，心裡一緊。'],
    ['li', '“他死了。”李华说。纸上只有“王明”二字。'],
    ['li', '「他死了。」李華說。紙上只有「王明」二字。'],
    ['li', '“他死了。”李华说。墙上写着“王明”二字。'],
    ['nobody', '“这是谁？”少年问。纸上只有“王明”二字。'],
    ['nobody', '「這是誰？」少年問。紙上只有「王明」二字。'],
    ['nobody', '“老人家，这是哪里？”牌上是“王明道场”四字。'],
    ['nobody', '「老人家，這是哪裡？」牌上是「王明道場」四字。'],
    ['nobody', '“快走！”纸上只有“问心无愧”四字，王明愣住了。'],
    ['nobody', '「快走！」紙上只有「問心無愧」四字，王明愣住了。'],
    /* A written word cuts no search: only its blanked inside keeps the verb out. */
    ['nobody', '“快走！”墙上写着“问心无愧”四字，王明愣住了。'],
    ['nobody', '“懂了吗？”师父看着他。王明想起“道”字，默然。'],
    ['nobody', '「懂了嗎？」師父看著他。王明想起「道」字，默然。'],
  ])('a mentioned word names nobody (%s): %s', (who, body) => {
    expect(speech(body)).toEqual([who]);
  });

  /* Every entry of the list of sounds, in a clause of its own behind the word. */
  it.each([
    ...['发出', '迸出', '吐出', '挤出', '蹦出', '喝出', '嚷', '吼', '念出', '叫出'].map(
      (w) => `王明想起“好”字，${w}了一声。`,
    ),
    ...['發出', '迸出', '吐出', '擠出', '蹦出', '喝出', '嚷', '吼', '唸出', '叫出'].map(
      (w) => `王明想起「好」字，${w}了一聲。`,
    ),
    '王明想起“娘”字，脱口而出。',
    '王明想起「娘」字，脫口而出。',
    '王明想起“芝麻开门”四字，念了出来。',
    '王明想起「芝麻開門」四字，唸了出來。',
    '王明想起“娘”字，那字就从嘴里蹦了出来。',
    '王明想起“娘”字，终于从喉咙里挤了出来。',
    /* The sound stands in front of the term only. */
    '王明大吼一声，这“滚”字用的是全身力气。',
    '王明想起“芝麻开门”四字，冲着石壁吼了出来。',
    '王明想起「芝麻開門」四字，衝著石壁吼了出來。',
    '王明猛然记起“投降”二字，嚷了起来。',
    '王明猛然記起「投降」二字，嚷了起來。',
    '王明憋红了脸，这“滚”字用的是全身力气，从牙缝里迸出来。',
    '王明憋紅了臉，這「滾」字用的是全身力氣，從牙縫裡迸出來。',
  ])('a sound let out elsewhere in the sentence keeps it speech: %s', (body) => {
    expect(speech(body)).toHaveLength(1);
  });

  it.each([
    '王明大吼一声。他想起“娘”字，默然。',
    '王明大吼一聲。他想起「娘」字，默然。',
    '王明想起“娘”字，默然。随即吼了一声。',
    '王明想起「娘」字，默然。隨即吼了一聲。',
  ])('a sound in another sentence does not count: %s', (body) => {
    expect(speech(body)).toEqual([]);
  });

  /* The one speech is the other quoted piece: the mentioned word stays narration. */
  it.each([
    '王明嚷了一句“走”，想起“娘”字。',
    '王明嚷了一句「走」，想起「娘」字。',
    '王明想起“娘”字，“走”，王明吼了一声。',
    '王明想起「娘」字，「走」，王明吼了一聲。',
  ])('a sound beyond another quoted piece does not count: %s', (body) => {
    expect(speech(body)).toHaveLength(1);
  });

  it.each([
    '王明想起“娘”字，低声说了一遍。',
    '王明想起「娘」字，低聲說了一遍。',
    '王明急了，那“滚”字用力一甩。',
    '王明急了，那「滾」字用力一甩。',
    /* A smile in the term's own clause. */
    '王明想起“娘”字笑了。',
  ])('stays speech: %s', (body) => {
    expect(speech(body)).toHaveLength(1);
  });

  it.each([
    '王明以为这“好”二字用得妙。',
    '王明以為這「好」二字用得妙。',
  ])('a word of thinking with a pointing word, both scripts: %s', (body) => {
    expect(speech(body)).toEqual([]);
  });
});

describe('parser — a mentioned term bounds the search for who speaks (PR #6863)', () => {
  const idx = buildNameIndex(
    [
      { id: 'wang', name: '王明' },
      { id: 'li', name: '李华', aliases: ['李華'] },
    ],
    conventionsFor('zh')!,
  );
  const speech = (body: string) =>
    spansOf(parseChapterStructure(body, idx))
      .filter((s) => s.kind === 'speech')
      .map((s) => s.speaker?.characterId ?? 'nobody');

  it.each([
    /* The verb of saying beside the line answers, and a later name does not. */
    ['li', '“他死了。”李华说。她想起“娘”字，王明点了点头。'],
    ['li', '「他死了。」李華說。她想起「娘」字，王明點了點頭。'],
    ['nobody', '“这是谁？”少年问。她想起“娘”字，王明点了点头。'],
    ['nobody', '「這是誰？」少年問。她想起「娘」字，王明點了點頭。'],
    /* Two terms in one gap: the first one bounds it. */
    ['li', '“他死了。”李华说。她想起“娘”字，又想起“爹”字，王明点了点头。'],
    ['li', '「他死了。」李華說。她想起「娘」字，又想起「爹」字，王明點了點頭。'],
    /* The term directly behind the narration's first word. */
    ['li', '“他死了。”李华说。想起“娘”字，王明点了点头。'],
    ['li', '「他死了。」李華說。想起「娘」字，王明點了點頭。'],
    /* Nothing beside the line names anybody, so a name behind the term does not either. */
    ['nobody', '“走。”她想起“娘”字，王明点了点头。'],
    ['nobody', '「走。」她想起「娘」字，王明點了點頭。'],
    ['nobody', '“走。”她想起“娘”字。李华说道。'],
    ['nobody', '「走。」她想起「娘」字。李華說道。'],
    ['nobody', '“走。”想起“娘”字。王明点了点头。'],
    ['nobody', '「走。」想起「娘」字。王明點了點頭。'],
    /* A nod in front of the term still names, though the same name stands behind it. */
    ['wang', '“走。”王明笑了，想起“娘”字。李华说道。'],
    ['wang', '「走。」王明笑了，想起「娘」字。李華說道。'],
    /* A tag in front of a line: the stretch behind the last term. */
    ['li', '王明想起“娘”字。李华道：“走。”'],
    ['li', '王明想起「娘」字。李華道：「走。」'],
    ['nobody', '李华说。王明想起“娘”字：“走。”'],
    ['nobody', '李華說。王明想起「娘」字：「走。」'],
    ['li', '王明想起“娘”字。想起“爹”字。李华道：“走。”'],
    ['li', '王明想起「娘」字。想起「爹」字。李華道：「走。」'],
    /* A written word does not bound the search: the narrator's sentence runs on. */
    ['wang', '“走。”看着“滚”字。王明笑了。'],
    ['wang', '「走。」看著「滾」字。王明笑了。'],
  ])('who speaks, with a term in the narration (%s): %s', (who, body) => {
    expect(speech(body)).toEqual([who]);
  });

  /* A verb of saying in the term's own sentence: the piece is speech, not a term. */
  it.each([
    '“走。”王明看着“滚”字说。',
    '「走。」王明看著「滾」字說。',
    '王明想起“娘”字道：“走。”',
    '王明想起「娘」字道：「走。」',
  ])('a tag across a quoted word keeps it speech: %s', (body) => {
    expect(speech(body)).toHaveLength(2);
  });

  it('the narration is still one span across the term', () => {
    const [p] = parseChapterStructure('“他死了。”李华说。她想起“娘”字，王明点了点头。', idx);
    expect(p.spans.map((s) => s.kind)).toEqual(['speech', 'tag']);
  });
});

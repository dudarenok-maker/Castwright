/* Plan 317 part 2 -- the guard against a voice write that forgets the link mark.

   A writer that puts a voice on a cast row and does not tell `linked-voice.ts` makes a lent voice
   look like the row's own, and the next relink does not move it. No behaviour test fails for a
   writer nobody has written yet, so this one counts the writes in the source text.

   WHAT IT COUNTS, per non-test file under `server/src`, over the TypeScript syntax tree:

     - a write through `voiceUuid`, `overrideTtsVoices`, `ttsEngine`, `voiceStyle` or
       `matchedFrom`: an assignment of any operator, or a `delete`, with one of these names
       anywhere in the target (`c.voiceUuid =`, `next['voiceUuid'] =`,
       `row.overrideTtsVoices.qwen =`, `delete c.matchedFrom.byHand`);
     - each property of an object literal with one of these names (`{ ...c, voiceUuid }`), also
       where the literal is not spread onto a row, and a `...rest` binding that takes one off;
     - a whole row, or the whole list, put into a cast: a `characters` property or assignment, and,
       on a name that holds rows, an element write or delete under a key that is not a string
       (`cast.characters[at] = next`, `row[key] = value`), a `splice` that inserts, and
       `Object.assign`. A name holds rows when it is one of ROW_NAME, is a parameter typed with
       `Character`, or is declared in the file from an expression that mentions `characters`.

   A file's count must equal its entry in ALLOWED, in both directions. Before you raise one, read
   the write: a value that comes through a link goes through `linked-voice.ts` (`takeFromLink`,
   `carryLent`, `ownValue`, `dropLink`, `markFilled`, `lendDesign`, `withGeneratedPersona`).

   WHAT IT DOES NOT SEE:
     - a write through a second name for a value inside a row
       (`const slot = row.overrideTtsVoices.qwen; slot.name = x`);
     - a field name held in a variable, on a name that does not hold rows (`thing[key] = value`);
     - a row list under a name that is none of the above (`const list = loaded.entries`), and a
       name that holds rows only by a type alias without `Character` in it;
     - a row added by `push`, `unshift` or an array literal, until the list is put into a cast
       under a `characters` name; a list handed to a writer as a bare array argument;
     - `Reflect.set`, `Object.defineProperty`, and a write in a file outside `server/src`;
     - which write it is. One removed and one added in the same file leaves the count as it was. */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ts from 'typescript';
import { collectSourceFiles, parseGuardSource, unwrapExpression } from '../test-utils/guard-scan.js';

const SRC_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..'); // server/src

const FIELDS = new Set(['voiceUuid', 'overrideTtsVoices', 'ttsEngine', 'voiceStyle', 'matchedFrom']);
const ROW_NAME = /^(c|ch|char|character|row|next|merged|stored)$|(characters|chars|cast|roster|rows)$/i;

/** The name a property or element access reads, when the source spells it. */
const accessName = (e: ts.Expression): string | undefined => {
  if (ts.isPropertyAccessExpression(e)) return e.name.text;
  if (ts.isElementAccessExpression(e) && ts.isStringLiteralLike(e.argumentExpression)) {
    return e.argumentExpression.text;
  }
  return undefined;
};

/** Is one of FIELDS anywhere on the way to what is written? */
function throughField(target: ts.Expression): boolean {
  let e = unwrapExpression(target);
  while (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) {
    if (FIELDS.has(accessName(e) ?? '')) return true;
    e = unwrapExpression(e.expression);
  }
  return false;
}

/** The names this file gives to rows or lists of rows, beside ROW_NAME. */
function rowAliases(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const visit = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) {
      const list = n.parent.parent;
      const from = ts.isForOfStatement(list) ? list.expression : n.initializer;
      if (from && /\bcharacters\b/.test(from.getText(sf))) names.add(n.name.text);
    }
    if (ts.isParameter(n) && ts.isIdentifier(n.name) && n.type?.getText(sf).includes('Character')) {
      names.add(n.name.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return names;
}

/** `line: text` for every counted write in `content`. */
function scanSource(content: string, fileName = 'x.ts'): string[] {
  const sf = parseGuardSource(content, fileName);
  const aliases = rowAliases(sf);
  const found: string[] = [];
  const add = (n: ts.Node): void => {
    const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
    found.push(`${line}: ${n.getText(sf).replace(/\s+/g, ' ').slice(0, 100)}`);
  };
  /* `cast.characters[i]` is judged by `cast.characters`. */
  const holdsRows = (e: ts.Expression): boolean => {
    let base = unwrapExpression(e);
    if (ts.isElementAccessExpression(base)) base = unwrapExpression(base.expression);
    const name = ts.isIdentifier(base) ? base.text : accessName(base);
    return !!name && (ROW_NAME.test(name) || aliases.has(name));
  };
  /* An element under a key that is not spelled out, on a name that holds rows. */
  const rowElement = (e: ts.Expression): boolean =>
    ts.isElementAccessExpression(e) &&
    !ts.isStringLiteralLike(e.argumentExpression) &&
    holdsRows(e.expression);

  const visit = (n: ts.Node): void => {
    if (
      ts.isBinaryExpression(n) &&
      n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      n.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    ) {
      const target = unwrapExpression(n.left);
      if (throughField(target) || accessName(target) === 'characters' || rowElement(target)) add(n);
    } else if (ts.isDeleteExpression(n)) {
      const target = unwrapExpression(n.expression);
      if (throughField(target) || rowElement(target)) add(n);
    } else if (
      (ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) &&
      ts.isObjectLiteralExpression(n.parent)
    ) {
      const key = ts.isComputedPropertyName(n.name)
        ? n.name.expression.getText(sf).replace(/['"`]/g, '')
        : n.name.text;
      if (FIELDS.has(key) || key === 'characters') add(n);
    } else if (
      ts.isObjectBindingPattern(n) &&
      n.elements.some((e) => e.dotDotDotToken) &&
      n.elements.some((e) => FIELDS.has((e.propertyName ?? e.name).getText(sf)))
    ) {
      add(n.parent);
    } else if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const { name, expression } = n.expression;
      const assign = name.text === 'assign' && expression.getText(sf) === 'Object';
      if (assign && n.arguments[0] && holdsRows(n.arguments[0])) add(n);
      const inserts = n.arguments.length > 2 || n.arguments.some(ts.isSpreadElement);
      if (name.text === 'splice' && inserts && holdsRows(expression)) add(n);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

/** File (under `server/src`) -> the writes it holds, and why they are right. "Step N" is the later
    step of #6391 that changes the named writes. */
const ALLOWED: Record<string, { writes: number; why: string }> = {
  'analyzer/attribution-eval/capture.ts': {
    writes: 1,
    why: 'evaluation tool: a roster snapshot of id and name, no cast row and no voice.',
  },
  'analyzer/attribution-eval/format-matrix/pdnc.ts': {
    writes: 2,
    why: 'evaluation tool: rosters read from a test corpus, no cast.json.',
  },
  'analyzer/attribution-eval/format-matrix/pilot.ts': {
    writes: 1,
    why: 'evaluation tool: a roster for a pilot run, no cast.json.',
  },
  'analyzer/attribution-eval/format-matrix/sample-library.ts': {
    writes: 1,
    why: 'evaluation tool: an empty sample roster.',
  },
  'analyzer/attribution-eval/format-matrix/sample.ts': {
    writes: 2,
    why: 'evaluation tool: sample rosters, no cast.json.',
  },
  'analyzer/attribution-eval/roster-schema.ts': {
    writes: 1,
    why: 'a zod schema of an evaluation roster, not a write.',
  },
  'analyzer/attribution-eval/run-eval.ts': {
    writes: 1,
    why: 'evaluation tool: rows with id, name and colour only.',
  },
  'analyzer/byline-author-guard.ts': {
    writes: 4,
    why: 'drops the author from a roster the model returned; a fresh row has no link.',
  },
  'analyzer/fold-minor-cast.ts': {
    writes: 2,
    why: 'folds minor characters in an analysis roster; no voice value changes.',
  },
  'analyzer/narrator-identity.ts': {
    writes: 2,
    why: 'the default persona of a narrator that has none, on an analysis row. It does not come through a link.',
  },
  'analyzer/roster-dedup.ts': {
    writes: 4,
    why: 'merges duplicate analysis rows and carries the planned matchedFrom of their ids; no voice value changes.',
  },
  'analyzer/stage1-chunk.ts': {
    writes: 3,
    why: 'the roster of the chunks of one analysis, as the model returned it.',
  },
  'analyzer/third-party-front-matter-guard.ts': {
    writes: 2,
    why: 'drops front-matter names from an analysis roster.',
  },
  'gpu/engine-device-state.ts': {
    writes: 1,
    why: 'not a cast row: a map of engine to device.',
  },
  'handoff/schemas.ts': {
    writes: 11,
    why: 'zod schemas of the model output and the handoff, not writes.',
  },
  'import/scan-import-folder.ts': {
    writes: 1,
    why: 'the list of rows of an import preview, not a cast write.',
  },
  'routes/analysis.ts': {
    writes: 51,
    why: 'rosters of the analysis job and its live view; analysis-cast-io.ts carries the voice fields from disk. linkSeriesReuseOnNewRows copies what the link pass wrote, mark included (series-reuse-link.ts).',
  },
  'routes/assign-series-all.ts': {
    writes: 6,
    why: '"All books": one voice for a whole group, chosen by the user, and the slot moved to a copy. The mark of a linked row comes from the marker of voices-auto.ts (markWritten).',
  },
  'routes/book-state.ts': {
    writes: 12,
    why: 'the cast save (keepOwnAndLent, markSaveFills mark what it fills), the rows as rendered for the page, and the reparse carryover, which takes PRESERVED_VOICE_FIELDS with linkedVoice.',
  },
  'routes/cast-add-from-roster.ts': {
    writes: 2,
    why: 'a new row with a link and no voice of its own. Steps 15-18b (hand link: byHand and the voice) change the matchedFrom write.',
  },
  'routes/cast-aliases.ts': {
    writes: 4,
    why: 'unlinking an alias: a row that leaves a share takes her voice as her own on purpose (withOwnVoice).',
  },
  'routes/cast-copy-voice.ts': {
    writes: 6,
    why: 'a copy the user made on this row: her own on purpose. Steps 19a-24 (followers) change this route.',
  },
  'routes/cast-create.ts': {
    writes: 1,
    why: 'adds a new character, which has no link and no voice.',
  },
  'routes/cast-decline-voice-link.ts': {
    writes: 1,
    why: 'a response body, not a row write.',
  },
  'routes/cast-design.ts': {
    writes: 1,
    why: 'the generated persona, through withGeneratedPersona (linked-voice.ts).',
  },
  'routes/cast-link-prior.ts': {
    writes: 7,
    why: 'the hand link: the voice comes from takeFromLink (linked-voice.ts); here are the link itself, the casts written, the answer, and the rows of the same book that move back after a "Don\'t reuse".',
  },
  'routes/cast-merge-suggestions.ts': {
    writes: 1,
    why: 'puts the merged list of performCastMerge into the answer. Followers of a merged row: steps 19a-24.',
  },
  'routes/cast-merge.ts': {
    writes: 4,
    why: 'the list after a merge: the kept row keeps its own values and mark. Steps 19a-24 move the followers of the removed row.',
  },
  'routes/cast-not-linked-to.ts': {
    writes: 4,
    why: 'writes "Not the same character" marks; no voice value changes.',
  },
  'routes/cast-save-links.ts': {
    writes: 21,
    why: 'the cast save puts back what an unlink or a move of a link must not lose, and keeps lent values apart from her own. A moved link takes its voice from takeFromLink; the rest copies fields from the row on disk or from that result. A move within one person stores what came through the old link and marks it with markFilled and ownValue.',
  },
  'routes/cast-save-marks.ts': {
    writes: 8,
    why: 'the cast save marks what it filled and sets byHand on a link that gets its first mark, and keeps the link and voice on disk when a save names another character for a link made by hand (keepHandLinks copies disk values only).',
  },
  'routes/cast-series-patch.ts': {
    writes: 2,
    why: 'changes gender, age and tone only.',
  },
  'routes/chapter-qa-repair.ts': {
    writes: 2,
    why: 'a copy of the cast for one render, never saved.',
  },
  'routes/chapter-splice.ts': {
    writes: 2,
    why: 'a copy of the cast for one render, never saved.',
  },
  'routes/generation.ts': {
    writes: 4,
    why: 'a copy of the cast for one render; its forced engine is taken off again.',
  },
  'routes/library-cast-override.ts': {
    writes: 3,
    why: 'merges description, gender, age, tone and aliases of two rows; each keeps its own voice.',
  },
  'routes/prepare-link.ts': {
    writes: 3,
    why: 'a uuid that came through the link is dropped, as is one of a never saved voice with no file on a hand link; a never saved voice that has one gets its slot as her own.',
  },
  'routes/qwen-voice.ts': {
    writes: 68,
    why: 'designs, Keep, uuid mints, separations, "Don\'t reuse" and emotions: lent values go through keepLent, lendDesign, ownValue, asDesigned or lentCopy; withKeptSlot names only an empty slot of the file a Keep just wrote; the rest are request values and answers. Steps 25-30 (saves) change the design writes. FINDING: takeUnfinishedUuid adds a voiceUuid to a row without keepLent.',
  },
  'routes/series-cast.ts': {
    writes: 1,
    why: 'a response body, not a row write.',
  },
  'routes/series-roster.ts': {
    writes: 1,
    why: 'a response body, not a row write.',
  },
  'routes/single-design.ts': {
    writes: 3,
    why: 'arguments of the series save after a design (voices.ts writes). Steps 25-30 change the save.',
  },
  'routes/voice-library.ts': {
    writes: 22,
    why: 'My voices: assign, "Only this book", remove and rebaseline write the chosen voice without linkedVoice, so it reads as her own; the others are requests and answers. A remove on a linked row also drops the uuid and engine choice of the removed voice, before Auto takes the linked ones (voices-auto.ts). "All books" marks its linked rows through the marker of voices-auto.ts.',
  },
  'routes/voice-match.ts': {
    writes: 1,
    why: 'a response body of the matcher.',
  },
  'routes/voice-override-linked.ts': {
    writes: 15,
    why: 'the series write and rebaseline: they write the chosen voice, and the mark of a linked row comes from the marker of voices-auto.ts (markWritten).',
  },
  'routes/voice-style.ts': {
    writes: 1,
    why: 'the input of the persona generator; it saves through cast-design.ts.',
  },
  'routes/pick-question.ts': {
    writes: 3,
    why: 'a ready-made voice picked for the whole series: the slot and the engine of each row of the group, as PUT /override writes them; the mark of a linked row comes from markWritten (the pick steps of voices-auto.ts).',
  },
  'routes/voices-auto.ts': {
    writes: 6,
    why: 'an Auto on a linked row gives up her own slots, uuid and engine, then takes the linked voice through takeFromLink and sets byHand on a first mark; a follower who keeps her voice for good leaves the mark through ownValue.',
  },
  'routes/voice-follow.ts': {
    writes: 20,
    why: 'what a follower plays is stored on her before the character she follows moves: lent through markFilled, her own under a `{ from }` mark on a locked row; a first mark sets byHand. After that write a follower takes the new voice through takeFromLink; the rest is the voice put in front of it (her own lent values where X has none and the user cleared nothing), the comparison of what is stored, and byHand on a first mark. One more before that write: a uuid with no slot that is the linked row\'s goes into her mark. And at a confirm, the mark `oldLent` gives an unmarked row is put on it for takeFromLink.',
  },
  'routes/voices.ts': {
    writes: 20,
    why: 'the voice listing (not saved), and the pick, Auto and drawer Save writes, which keep a value lent only when the same name is written back (carryLent). Steps 25-30 change them.',
  },
  'store/analysis-cache.ts': {
    writes: 2,
    why: 'not a cast row: rows of the analysis cache.',
  },
  'store/cast-name-match.ts': {
    writes: 2,
    why: 'giveSeriesVoice puts back the engine and the persona the row had before it took the link, its voice and its mark.',
  },
  'store/cast-merge-suggestions.ts': {
    writes: 1,
    why: 'the list of rows handed to the suggestion finder.',
  },
  'store/not-linked-edges.ts': {
    writes: 1,
    why: 'writes "Not the same character" marks; no voice value changes.',
  },
  'store/merge-analysis-cast.ts': {
    writes: 3,
    why: 'copies to compare two rows of one name, never written. A join copies SERIES_VOICE_FIELDS, the mark with the voice.',
  },
  'store/plan-overlay.ts': {
    writes: 6,
    why: 'analysis rows: the link of a joined row comes from its prior row, voice fields stay with merge-analysis-cast.ts.',
  },
  'store/reject-edge-reconcile.ts': {
    writes: 2,
    why: 'writes "Not the same character" marks; no voice value changes.',
  },
  'tts/cast-as-rendered.ts': {
    writes: 17,
    why: 'what a render sees: works on copies, and puts the borrowed values from the mark on them.',
  },
  'tts/design-voice-core.ts': {
    writes: 2,
    why: 'the empty row a library design starts from, on no cast.',
  },
  'tts/hydrate-reused-voice.ts': {
    writes: 10,
    why: 'the pure resolver of a linked voice; a caller that saves its result marks it (markFilled, markSaveFills).',
  },
  'tts/normalise-cast-character.ts': {
    writes: 2,
    why: 'moves the legacy single slot into the slot map; the same voice.',
  },
  'tts/qwen-run-needs.ts': {
    writes: 1,
    why: 'a copy of a row for counting which models a run needs.',
  },
  'tts/qwen-tier-needs.fixtures.ts': {
    writes: 7,
    why: 'test fixtures, no cast.json.',
  },
  'tts/synthesise-chapter.ts': {
    writes: 3,
    why: 'rows and results of one render, never saved to cast.json.',
  },
  'tts/verify-designed-voice-language.ts': {
    writes: 1,
    why: 'takes a voice of the wrong language off the render copy only.',
  },
  'workspace/analysis-cast-io.ts': {
    writes: 5,
    why: 'the analysis job writes its roster; voice fields of prior rows are carried over, linkedVoice with them.',
  },
  'workspace/analyzer-endpoints.ts': {
    writes: 1,
    why: 'not a cast row: the list of analyzer endpoints.',
  },
  'workspace/borrowed-voice-link.ts': {
    writes: 5,
    why: 'withoutVoiceLink deletes linkedVoice with matchedFrom; withoutQwenSlot drops a slot of a render copy or of a row whose caller marks it. withoutSpentOwnMark drops the uuid of a row with no link and no slot left.',
  },
  'workspace/chapter-take.ts': {
    writes: 2,
    why: 'not a cast row: fields of a chapter take.',
  },
  'workspace/linked-voice.ts': {
    writes: 50,
    why: 'the module itself: the mark and the rows its functions return.',
  },
  'workspace/preserve-cast-voices.ts': {
    writes: 13,
    why: 'the cast save takes voice fields and linkedVoice from disk, never from the client.',
  },
  'workspace/same-person.ts': {
    writes: 1,
    why: 'a lookup value, not a row write.',
  },
  'workspace/scan.ts': {
    writes: 3,
    why: 'library listing rows; nothing is saved from them.',
  },
  'workspace/series-full-cast-scan.ts': {
    writes: 1,
    why: 'a read of the series cast for a listing.',
  },
  'workspace/series-memory.ts': {
    writes: 1,
    why: 'the list of characters a series memory carries; no voice value changes.',
  },
  'workspace/series-reuse-link.ts': {
    writes: 30,
    why: 'the link pass marks its first link (markOfLink); a removed link keeps the voice with dropLink, and a language change takes the lent values off. Steps 15-18b (automatic match) touch the link pass.',
  },
  'workspace/series-voice-group.ts': {
    writes: 5,
    why: 'candidate records that describe a voice, and the pseudo-row that steps up a link to read it; not row writes.',
  },
  'workspace/user-settings.ts': {
    writes: 2,
    why: 'not a cast row: the user settings.',
  },
  'workspace/variant-base-rev.ts': {
    writes: 1,
    why: 'records the base revision of emotion files in the slot; the voice name does not change, and emotions are not compared by the mark.',
  },
  'workspace/voice-library-usage.ts': {
    writes: 4,
    why: 'deleting a My voice clears it from the rows the user confirmed; a cleared value is not in any mark comparison.',
  },
};

/** One line per file whose writes differ from `allowed`. */
function differences(
  writes: Map<string, string[]>,
  allowed: Record<string, { writes: number }>,
): string[] {
  const files = new Set([...writes.keys(), ...Object.keys(allowed)]);
  return [...files].sort().flatMap((file) => {
    const found = writes.get(file) ?? [];
    const listed = allowed[file]?.writes ?? 0;
    if (found.length === listed) return [];
    return [
      `${file}: ${found.length} voice write(s), ${listed} listed. A value that comes through a ` +
        `link goes through workspace/linked-voice.ts; then set the count in ` +
        `linked-voice.guard.test.ts.\n    ${found.join('\n    ')}`,
    ];
  });
}

function scanTree(): Map<string, string[]> {
  const writes = new Map<string, string[]>();
  for (const path of collectSourceFiles(SRC_ROOT)) {
    const file = relative(SRC_ROOT, path).split(sep).join('/');
    if (/(^|\/)(__test-helpers__|test-utils)\/|^test-setup\.ts$/.test(file)) continue;
    const found = scanSource(readFileSync(path, 'utf8'), file);
    if (found.length) writes.set(file, found);
  }
  return writes;
}

describe('a voice write goes through linked-voice.ts or is listed', () => {
  it('every file has exactly the writes its entry names', () => {
    expect(differences(scanTree(), ALLOWED)).toEqual([]);
  });

  it('every entry says why', () => {
    for (const [file, { why }] of Object.entries(ALLOWED)) {
      expect(why.length, file).toBeGreaterThan(20);
    }
  });

  it('names the file, the count and linked-voice.ts', () => {
    const [line] = differences(new Map([['routes/x.ts', ['3: c.voiceUuid = x']]]), {});
    expect(line).toContain('routes/x.ts: 1 voice write(s), 0 listed');
    expect(line).toContain('linked-voice.ts');
    expect(line).toContain('3: c.voiceUuid = x');
  });

  it('names a listed file that has fewer writes than its entry', () => {
    expect(differences(new Map(), { 'routes/x.ts': { writes: 2 } })[0]).toContain(
      'routes/x.ts: 0 voice write(s), 2 listed',
    );
  });

  it.each([
    'c.voiceUuid = x;',
    "next['voiceUuid'] = x;",
    'c.ttsEngine ??= x;',
    'row.overrideTtsVoices.qwen = slot;',
    'row.overrideTtsVoices![engine] = slot;',
    '(c as Row).voiceStyle = x;',
    'c.matchedFrom.byHand = true;',
    'delete c.voiceUuid;',
    "delete next['matchedFrom'];",
    'const a = { ...c, voiceUuid };',
    "const a = { ...c, ['voiceStyle']: x };",
    'const a = { ...c, ...(x ? { ttsEngine: x } : {}) };',
    'Object.assign(a, { overrideTtsVoices: x });',
    'const { voiceUuid, ...rest } = c;',
    'cast.characters[at] = next;',
    'characters[0] = next;',
    'nextCharacters[i] = next;',
    'cast.characters = cast.characters.map(apply);',
    'write(path, { ...cast, characters: cast.characters.map(apply) });',
    'write(path, { characters });',
    'cast.characters.splice(at, 1, next);',
    'Object.assign(c, voiced);',
    'Object.assign(cast.characters[i], voiced);',
    'row[key] = value;',
    'delete (c as unknown as Fields)[field];',
    'const list = cast.characters; list[i] = next;',
    'for (const target of cast.characters) Object.assign(target, voiced);',
    'function f(list: CastCharacter[]) { list[i] = next; }',
  ])('finds %s', (source) => {
    expect(scanSource(source)).toHaveLength(1);
  });

  it.each([
    'const a = c.voiceUuid;',
    'if (c.voiceUuid === x || c.ttsEngine !== y) f(c.overrideTtsVoices?.qwen);',
    'const { voiceUuid } = c;',
    'x = c.voiceStyle ?? y;',
    'interface R { voiceUuid?: string; characters: R[]; matchedFrom: null }',
    'type R = { ttsEngine: string; overrideTtsVoices: object };',
    'const a = cast.characters[at];',
    'const a = { ...c, name };',
    'Object.assign(job, patch);',
    'out[key] = value;',
    'cast.characters.splice(at, 1);',
    "// c.voiceUuid = x\nconst s = 'delete c.voiceUuid';",
  ])('does not count %s', (source) => {
    expect(scanSource(source)).toEqual([]);
  });
});

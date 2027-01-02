/* Zod schemas validating the JSON the analyzer (Gemini / Ollama) produces.
   Shapes mirror the OpenAPI Character / Chapter / Sentence definitions. */

import { z } from 'zod';

/* fs-25 — the fixed per-quote emotion enum. `neutral` (and absence) renders
   exactly as today on every engine; the four expressive values each select a
   pre-designed Qwen voice variant at synth time (no-op on Kokoro/XTTS).
   Single source of truth for the Zod layer; mirrored in openapi.yaml →
   api-types.ts for the frontend. Bounded to cap variant-design cost. */
export const EMOTIONS = ['neutral', 'whisper', 'angry', 'excited', 'sad'] as const;
export type Emotion = (typeof EMOTIONS)[number];

export const toneSchema = z
  .object({
    warmth: z.number().int().min(0).max(100).optional(),
    pace: z.number().int().min(0).max(100).optional(),
    authority: z.number().int().min(0).max(100).optional(),
    emotion: z.number().int().min(0).max(100).optional(),
  })
  .strict();

export const evidenceSchema = z
  .object({
    quote: z.string(),
    note: z.string().optional(),
  })
  .strict();

export const characterSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    role: z.string().min(1),
    color: z.string().min(1),
    lines: z.number().int().nonnegative().optional(),
    scenes: z.number().int().nonnegative().optional(),
    attributes: z.array(z.string()).optional(),
    /* Alternate names for this character, accumulated when the user merges
     a duplicate roster entry. Persisted for the voice matcher to pick up
     the same person across books in a series. */
    aliases: z.array(z.string()).optional(),
    /* Cross-book pairs this character has been explicitly marked as NOT
     the same person — e.g. teenage Wren vs adult Wren. Written
     symmetrically by POST /:bookId/cast/:characterId/not-linked-to.
     Optional + additive so older cast.json files keep validating. Plan 101. */
    notLinkedTo: z
      .array(
        z
          .object({
            bookId: z.string().min(1),
            characterId: z.string().min(1),
            /* #4988 — server-owned. 'inherited': the analysis plan overlay copied
               the entry onto a re-minted row. 'user': the not-linked-to route
               wrote it. Absent: a legacy entry or another writer's, treated as
               user-made. Optional + additive so older cast.json files keep
               validating. */
            origin: z.enum(['inherited', 'user']).optional(),
          })
          .strict(),
      )
      .optional(),
    /* #3992 — ids of earlier books this character's series voice link was
     declined from ("Don't reuse"). Server-owned, written by POST
     /:bookId/cast/:characterId/decline-voice-link. Optional + additive. */
    declinedVoiceFrom: z.array(z.string().min(1)).optional(),
    /* The voiceUuids that were declined, recorded with the books above: "not THIS
     voice" also excludes another book holding the same uuid. Same ownership. */
    declinedVoiceUuids: z.array(z.string().min(1)).optional(),
    /* #6283 — the shared-voice mark: it counts only while it equals `voiceId`.
     Server-owned. Optional + additive. */
    sharedVoiceId: z.string().optional(),
    /* #6283 — the own-voice mark: while it equals `voiceId`, the row has left the
     share and no write to that id reaches it. Server-owned, like the above. */
    ownVoiceId: z.string().optional(),
    /* Plan 317 (#6608) — which voice values on this row came through its link
     (`LinkedVoice`, `workspace/linked-voice.ts`). Server-owned. Optional + additive. */
    linkedVoice: z
      .object({
        from: z.object({ bookId: z.string().min(1), characterId: z.string().min(1) }).strict(),
        voiceUuid: z.string().optional(),
        ttsEngine: z.enum(['coqui', 'piper', 'kokoro', 'gemini', 'qwen']).optional(),
        voiceStyle: z.string().optional(),
        slots: z
          .partialRecord(
            z.enum(['coqui', 'piper', 'kokoro', 'gemini', 'qwen']),
            z.object({ name: z.string().optional(), libraryUuid: z.string().optional() }).strict(),
          )
          .optional(),
      })
      .strict()
      .optional(),
    tone: toneSchema.optional(),
    /* Optional voice-shaping hints. The skill prompt asks for these so the
     TTS picker doesn't have to scrape pronouns out of the description. Kept
     optional so previously cached analyses still validate. */
    gender: z.enum(['male', 'female', 'neutral']).optional(),
    ageRange: z.enum(['child', 'teen', 'adult', 'elderly']).optional(),
    description: z.string().optional(),
    /* Natural-language voice-design persona (plan 108). Generated per
       character by Gemini from the full profile + dialogue evidence and
       editable by the user; seeds the Qwen sidecar's bespoke voice-design
       flow. Optional + additive so existing cast.json files keep
       validating. */
    voiceStyle: z.string().optional(),
    evidence: z.array(evidenceSchema).optional(),
    voiceState: z.enum(['generated', 'tuned', 'reused', 'locked']).optional(),
    matchedFrom: z
      .object({
        bookTitle: z.string(),
        confidence: z.number().min(0).max(1),
      })
      .nullable()
      .optional(),
    /* How Phase 0a found this character. `'dialogue'` (default): the analyzer
       observed a verbatim utterance attributed to them. `'narrator-mention'`:
       the analyzer saw them named by narration with a role/relationship
       marker ("his bodyguard, Sela"; "Garrow, Wren's goblin bodyguard")
       but no quoted dialogue. The minor-cast fold treats these differently
       — narrator-mention entries with a protected role survive the
       <3-lines threshold so canonical-but-rarely-quoted characters
       (bodyguards / mentors / family) stay on the roster instead of being
       silently bucketed into unknown-male/unknown-female. Field is
       optional + additive: existing analyses lack it (undefined treated
       as 'dialogue' by the fold). */
    detectionSource: z.enum(['dialogue', 'narrator-mention']).optional(),
  })
  .strict();

export const chapterStub = z.object({
  id: z.number().int().positive(),
  title: z.string().min(1),
});

export const stage1Schema = z
  .object({
    characters: z.array(characterSchema).min(1),
    chapters: z.array(chapterStub).min(1),
  })
  .strict();

/* Per-chapter cast detection (Phase 0a). The route loops over chapters,
   each call returns the characters that appear in THIS chapter (new +
   recurring); the route merges them into a running roster and emits a
   `cast-update` SSE event after each merge. No `chapters` field — the
   parser's chapter list is already authoritative. */
export const stage1ChapterSchema = z
  .object({
    characters: z.array(characterSchema),
  })
  .strict();

export const sentenceSchema = z
  .object({
    id: z.number().int().positive(),
    chapterId: z.number().int().positive(),
    characterId: z.string().min(1),
    text: z.string().min(1),
    confidence: z.number().min(0).max(1).optional(),
    /* fs-25 — optional per-quote delivery emotion (4a Phase-1 inline). Absent
       = neutral. Strictly additive: pre-fs-25 analyses validate unchanged. */
    emotion: z.enum(EMOTIONS).optional(),
    /* fs-57 — optional free-text delivery direction (English), live on the
       Qwen 1.7B liveInstruct path. Absent ⇒ today's behaviour. Additive. */
    instruct: z.string().optional(),
    /* fs-57 — Stage 3 authored a non-verbal vocalization into `text`. Drives
       the srv-31 ASR carve-out. Additive. */
    vocalization: z.boolean().optional(),
    /* fs-58 Unit B — flag_nonstory soft-exclude. Absent/false ⇒ synthesised
       as today; true ⇒ filtered out of buildSentenceGroups. Additive. */
    excludeFromSynthesis: z.boolean().optional(),
    /* #1679 — read-only editorial display flag: true on the first sentence
       after a word-free scene break (`* * *`, `<hr>`) in the source. Set by
       the post-attribution annotateSceneBreaks pass, never by the model, so
       .strict() validation of model output is unaffected. Additive. */
    sceneBreakBefore: z.boolean().optional(),
    /* #1984 D18 — the characterId this sentence carried before a
       post-stage-2 step DEMOTED it (never written by the model). Written by
       these demotion sites: reconcileSentenceCharacterIds,
       applyNarratorDefault, the dialogue-structure engine's correction pass
       (cross-examine.ts), stripThirdPartyFrontMatter, and
       rerouteDeletedTargets (the plan persist's reroute of a deleted
       target's lines to narrator). Cleared by steps
       that re-assign rather than demote (escalation, tagged-line
       recovery). The field is scoped to demotions to narrator (decided
       2026-12-04, #2331). The steps that re-assign a sentence to another
       character's id - dedupAndPrepare's merge rewrites, foldMinorCast,
       remapCjkHonorificIds,
       the plan overlay's id re-assignments (applyMatchPlan), performCastMerge
       (a merge whose target is the narrator moves lines to narrator) -
       do not write it, by that decision (the same persist's deleted-target
       reroute does, as a demotion to narrator), for the same reason
       escalation and tagged-line recovery
       clear it: a re-assignment is not a demotion. So on a narrator sentence
       its presence means "this sentence was demoted to narrator", and it never
       records that one of those steps renamed an id. They do not clear it
       either: a value the sentence already carried stays on the rewritten
       sentence (e.g. one the correction pass recorded), so on a character
       sentence it can name an id that was since merged away or renamed. Two
       qualifications: the
       dialogue-structure correction pass records every id it overwrites, so a
       sentence it moved to a character carries the field too; and absence is
       not proof that the model assigned narrator, because dedupAndPrepare's
       bare-first-person-pronoun fallback (dedupeRosterByName) and a
       performCastMerge into the narrator move lines to narrator without
       writing the field, and keep any value the sentence already carried
       (e.g. one the correction pass recorded), so a narrator sentence can
       carry a value that does not mark a demotion.
       Additive. */
    priorCharacterId: z.string().optional(),
  })
  .strict();

export const stage2Schema = z
  .object({
    sentences: z.array(sentenceSchema).min(1),
  })
  .strict();

/* Stage 2 now runs per-chapter — same shape, narrower scope. The route loops
   over chapters and concatenates the per-chapter sentence arrays. Keeping
   `stage2Schema` for backwards compat with any callers that still want the
   whole-manuscript shape (none today). */
export const stage2ChapterSchema = stage2Schema;

/* #2366 (plan 298) — the compact stage-2 reply: a speaker plus the opening words
   of each sentence-segment, and the section's last words. The server cuts the
   text out of the body (analyzer/stage2-compact.ts). No `.min()` on the strings:
   the Gemini schema adapter would drop it, so the rebuild checks non-empty on
   every engine instead. */
export const stage2CompactSchema = z
  .object({
    segments: z.array(
      z
        .object({
          who: z.string(),
          start: z.string(),
          confidence: z.number().min(0).max(1).optional(),
          emotion: z.enum(EMOTIONS).optional(),
        })
        .strict(),
    ),
    end: z.string(),
  })
  .strict();

/* #2366 (plan 298) — the "numbered units" stage-2 reply: one positional tuple
   `[line number, first word, speaker, extras?]` per server-built unit. No `.min()` on the
   strings or on `u`: the rebuild checks both on every engine. */
const stage2UnitsSplitSchema = z
  .object({
    start: z.string(),
    who: z.string(),
    e: z.enum(EMOTIONS).optional(),
    c: z.number().min(0).max(1).optional(),
  })
  .strict();
const stage2UnitsExtrasSchema = z
  .object({
    e: z.enum(EMOTIONS).optional(),
    c: z.number().min(0).max(1).optional(),
    split: stage2UnitsSplitSchema.optional(),
  })
  .strict();
export const stage2UnitsSchema = z
  .object({
    u: z.array(
      z.tuple([z.number().int(), z.string(), z.string(), stage2UnitsExtrasSchema.optional()]),
    ),
  })
  .strict();

/* What the engines are sent as grammar. Not the tuple: its draft-07 form is
   array-form `items`, which the Gemini adapter cannot carry. Positions are
   validated by `stage2UnitsSchema` above. */
const stage2UnitsGrammar = (text: z.ZodString) =>
  z
    .object({
      u: z.array(
        z
          .array(z.union([z.number().int(), text, stage2UnitsExtrasSchema]))
          .min(3)
          .max(4),
      ),
    })
    .strict();
export const stage2UnitsGrammarSchema = stage2UnitsGrammar(z.string());

/* #6593 — the Russian grammar: a tuple string cannot begin with a space or punctuation, so
   the first-word echo cannot be the dash that opens the line. Traps in Ollama's converter
   (0.40.26): `\s` in a class is silently dropped ("accepting any string"), `\u0000` escapes
   fail the request with 400, and `.` lets the model run out of the string. So the pattern
   holds the characters themselves, and goes through `meta`: `.regex()` would send
   `RegExp.source`, which escapes some of them. */
const NOT_A_WORD_START =
  ' -/:-@[-`{-~\u00a0-\u00bf\u2010-\u2027\u2030-\u205e\u2500-\u257f\u3000-\u303f\uff01-\uff0f';
export const stage2UnitsWordGrammarSchema = stage2UnitsGrammar(
  z.string().meta({ pattern: `^[^${NOT_A_WORD_START}][^"\\\\\\n\\r\\t]*$` }),
);

/* fs-33 — the emotion-only backfill pass. The analyzer reads a chapter's
   already-attributed sentences and returns ONLY {sentenceId, emotion} for the
   sentences it assigns a delivery emotion. Strict: no `characterId`/`text` —
   the pass must NOT re-attribute. `.min(1)` is deliberately omitted: a chapter
   the model leaves entirely neutral returns `{ annotations: [] }`. */
export const emotionAnnotationSchema = z
  .object({
    annotations: z.array(
      z
        .object({
          sentenceId: z.number().int().positive(),
          emotion: z.enum(EMOTIONS),
        })
        .strict(),
    ),
  })
  .strict();

/* #1447 — Signal 2 of the third-party front-matter guard. A one-field yes/no
   chapter-level non-story classification. Strict: the model returns only
   { nonStory: boolean }. */
export const nonStoryClassificationSchema = z
  .object({ nonStory: z.boolean() })
  .strict();
export type NonStoryClassificationOutput = z.infer<typeof nonStoryClassificationSchema>;

export type Stage1Output = z.infer<typeof stage1Schema>;
export type Stage1ChapterOutput = z.infer<typeof stage1ChapterSchema>;
export type Stage2Output = z.infer<typeof stage2Schema>;
export type Stage2ChapterOutput = z.infer<typeof stage2ChapterSchema>;
export type Stage2CompactOutput = z.infer<typeof stage2CompactSchema>;
export type Stage2UnitsOutput = z.infer<typeof stage2UnitsSchema>;
export type CharacterOutput = z.infer<typeof characterSchema>;
export type SentenceOutput = z.infer<typeof sentenceSchema>;
export type EmotionAnnotationOutput = z.infer<typeof emotionAnnotationSchema>;

/* ── App-owned character fields (#7116) ─────────────────────────────────── */

/** A field that only the user or the app sets goes here. The analyzer grammar leaves it out, and a
    stage-1 reply that has it anyway loses it before the check. */
export const APP_OWNED_CHARACTER_FIELDS = [
  'voiceId',
  'voiceUuid',
  'ttsEngine',
  'ttsModelKey',
  'voiceStyle',
  'overrideTtsVoice',
  'overrideTtsVoices',
  'voiceState',
  'matchedFrom',
  'matchFactors',
  'notLinkedTo',
  'declinedVoiceFrom',
  'declinedVoiceUuids',
  'sharedVoiceId',
  'ownVoiceId',
  'linkedVoice',
] as const;

const appOwnedFields: ReadonlySet<string> = new Set(APP_OWNED_CHARACTER_FIELDS);

/* Before the strict check, so a wrong-typed value cannot fail the reply either. */
const replyCharacterSchema = z.preprocess(
  (raw) =>
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? Object.fromEntries(Object.entries(raw).filter(([key]) => !appOwnedFields.has(key)))
      : raw,
  characterSchema,
);

/** What checks a whole-book stage-1 model reply: stage1Schema, app-owned fields dropped. */
export const stage1ReplySchema = z
  .object({
    characters: z.array(replyCharacterSchema).min(1),
    chapters: stage1Schema.shape.chapters,
  })
  .strict();

/** What checks a per-chapter stage-1 model reply: stage1ChapterSchema, app-owned fields dropped. */
export const stage1ChapterReplySchema = z
  .object({
    characters: z.array(replyCharacterSchema),
  })
  .strict();

/* ── Analyzer grammar schemas (Task 6) ──────────────────────────────────────
   These are used ONLY to constrain the analyzer model's output via structured
   decoding (Ollama format / Gemini responseSchema). They are NEVER used for
   validation of stored cast.json files — that stays characterSchema / stage1*
   (all tone fields optional there so old files keep validating).

   The grammar makes tone REQUIRED so the model is nudged to emit all four
   axes every time. */

export const requiredToneSchema = z
  .object({
    warmth: z.number().int().min(0).max(100),
    pace: z.number().int().min(0).max(100),
    authority: z.number().int().min(0).max(100),
    emotion: z.number().int().min(0).max(100),
  })
  .strict();

/* The listed fields that characterSchema has; `.omit` refuses a key that is not in the shape. */
const appOwnedInShape = Object.fromEntries(
  APP_OWNED_CHARACTER_FIELDS.filter((key) => key in characterSchema.shape).map((key) => [key, true]),
) as Record<Extract<(typeof APP_OWNED_CHARACTER_FIELDS)[number], keyof typeof characterSchema.shape>, true>;

/** Character schema for the analyzer GRAMMAR — tone AND gender required so
    constrained decoding forces the model to emit them on every character.
    `gender` is optional in `characterSchema` (validation), but a small local
    model (gemma4-e4b) reliably emits only the fields the grammar marks
    required: with gender optional it dropped gender on ~all characters of a
    Russian per-chapter run (tone, which IS required, came through 100%), which
    in turn disabled the roster-dedup cross-gender merge gate and let female
    minors collapse into a male row. Forcing gender here mirrors the tone fix.
    `neutral` is always an available enum value, so constrained decoding can
    never deadlock on it. Never used for validation (that stays
    characterSchema, gender + tone optional so old cast.json files load). */
export const analyzerCharacterSchema = characterSchema
  .omit(appOwnedInShape)
  .extend({
    tone: requiredToneSchema,
    gender: z.enum(['male', 'female', 'neutral']),
  });

/** Grammar variant of stage1ChapterSchema — embeds analyzerCharacterSchema
    so the model must emit tone AND gender on every character it returns. */
export const stage1ChapterGrammarSchema = z
  .object({
    characters: z.array(analyzerCharacterSchema),
  })
  .strict();

/** Grammar variant of stage1Schema — embeds analyzerCharacterSchema. */
export const stage1GrammarSchema = z
  .object({
    characters: z.array(analyzerCharacterSchema).min(1),
    chapters: stage1Schema.shape.chapters,
  })
  .strict();

/* ── fs-58 Script Review schema (Task 6) ────────────────────────────────────
   Flat envelope for LLM script-review ops. No discriminated union — Gemini
   can't constrain it; Ollama only softly. This schema validates the model's
   response on BOTH engines (Ollama grammar + Gemini safeParse); a rejected op
   fails the chapter, so every op class lives here.

   Typical ops: strip_tag (remove formatting), split (sentence across speakers),
   extract_dialogue (narration → dialogue), merge (join sentences), fix_emotion
   (set delivery emotion). Each op carries an anchor or range for location,
   optional new-text / pieceCharacterIds / mergeIds / emotion, and a rationale
   + optional confidence score. */

export const scriptReviewSchema = z
  .object({
    ops: z.array(
      z
        .object({
          id: z.number().int().positive(),
          op: z.enum([
            'strip_tag',
            'split',
            'extract_dialogue',
            'merge',
            'fix_emotion',
            // fs-58 validate_instruct (origin/main, PR #1041):
            'validate_instruct',
            // fs-58 Unit B:
            'reattribute',
            'flag_nonstory',
          ]),
          newText: z.string().optional(),
          newInstruct: z.string().optional(),
          newVocalizationText: z.string().optional(),
          anchor: z.string().optional(),
          anchorEnd: z.string().optional(),
          pieceCharacterIds: z.array(z.string()).optional(),
          mergeIds: z.array(z.number().int().positive()).optional(),
          emotion: z.enum(EMOTIONS).optional(),
          // fs-58 validate_instruct (origin/main) — vocalization toggle:
          vocalization: z.boolean().optional(),
          // fs-58 Unit B — reattribute targets:
          characterId: z.string().optional(),
          proposed: z
            .object({
              name: z.string().min(1),
              gender: z.enum(['male', 'female', 'neutral']).optional(),
              ageRange: z.enum(['child', 'teen', 'adult', 'elderly']).optional(),
            })
            .strict()
            .optional(),
          rationale: z.string(),
          confidence: z.number().min(0).max(1).optional(),
        })
        .strict()
        .superRefine((op, ctx) => {
          if (op.op === 'reattribute') {
            const hasId = op.characterId != null;
            const hasProposed = op.proposed != null;
            if (hasId === hasProposed) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: 'reattribute requires exactly one of characterId or proposed',
              });
            }
          }
        }),
    ),
  })
  .strict();

export type ScriptReviewOp = z.infer<typeof scriptReviewSchema>['ops'][number];
export type ScriptReviewOutput = z.infer<typeof scriptReviewSchema>;

/* ── fs-57 Stage 3 instruct-annotation schema ────────────────────────────────
   The instruct-annotation pass reads a chapter's already-attributed sentences
   and returns ONLY {sentenceId, text?, instruct?, vocalization?} for sentences
   that need a delivery direction or vocalization flag. Strict: no `characterId`
   — the pass must NOT re-attribute. `.min(1)` is deliberately omitted: a
   chapter with nothing to annotate returns `{ annotations: [] }`. */
export const stage3ChapterSchema = z
  .object({
    annotations: z.array(
      z
        .object({
          sentenceId: z.number().int().positive(),
          text: z.string().optional(),
          instruct: z.string().optional(),
          vocalization: z.boolean().optional(),
        })
        .strict(),
    ),
  })
  .strict();

export type Stage3ChapterOutput = z.infer<typeof stage3ChapterSchema>;

/* ── srv-59 Task 9 — attribution-escalation schema ──────────────────────────
   The escalation pass resolves speaker attribution for a small window of
   flagged dialogue lines (see analyzer/dialogue-structure/escalation.ts,
   Task 9b). Unlike every other analyzer call, this reply is NOT
   schema-constrained through the stage2 grammar (its shape — a sparse
   {line, characterId} list — doesn't fit stage2ChapterSchema), and an
   empty/RECITATION-blocked reply must be OBSERVABLE rather than a thrown
   validation error. `.min(1)` is deliberately omitted: a window the model
   declines to resolve returns `{ assignments: [] }`, which is a valid,
   non-throwing outcome — the caller (escalateFlaggedWindows) just skips it. */
export const escalationSchema = z
  .object({
    assignments: z.array(
      /* Inner element deliberately NOT `.strict()` (unlike every other
         per-item schema in this file): an extra per-assignment key (e.g. a
         model stamping `confidence` onto its answer) is stripped rather than
         rejecting the whole reply — same tolerant-by-default behavior as
         `chapterStub` above. The OUTER envelope stays `.strict()`. */
      z.object({
        line: z.number().int(),
        characterId: z.string().min(1),
      }),
    ),
  })
  .strict();

export type EscalationOutput = z.infer<typeof escalationSchema>;

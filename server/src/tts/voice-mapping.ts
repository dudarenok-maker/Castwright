/* Map a frontend Voice (or a character stub) to an engine-specific prebuilt
   voice name. Deterministic so the same character always gets the same voice
   across sessions, regardless of engine. The analyzer's character attributes
   are *personality traits* (e.g. "sarcastic", "patient"), not voice
   descriptors, so the bulk of the signal comes from the character's prose
   description (he/she pronouns) and the optional tone metrics.

   Profile inference is engine-agnostic — only the final lookup table changes
   between engines. To add a new engine, add a PROFILE_VOICES table and a
   DESCRIPTIONS table and extend pickVoiceForEngine. */

import type { TtsEngine } from './index.js';
import type { Emotion } from '../handoff/schemas.js';
import { isCloneEngine, cloneStorageKey, libraryVoiceForEngine } from './clone-engines.js';
import { NARRATOR_CHARACTER_IDS } from '../analyzer/narrator-identity.js';

/* srv-43 — the on-disk/sidecar STORAGE key for a bespoke Qwen voice. Prefers
   the immutable voiceUuid (globally unique → no cross-series collision); else
   the legacy name-derived key (qwen-<voiceId??fallbackId>) — identical to
   deriveQwenVoiceId's output, so existing voices resolve unchanged. Pure;
   lives in tts/ so routes/qwen-voice.ts AND tts/verify-designed-voice-language.ts
   import it with no cross-layer cycle. */
export function qwenStorageKey(
  v: { voiceUuid?: string | null; voiceId?: string | null },
  fallbackId: string,
): string {
  return v.voiceUuid ? `qwen-${v.voiceUuid}` : `qwen-${v.voiceId ?? fallbackId}`;
}

/* fs-60 — per-engine language capability. '*' means "every language this app
   can ever detect" (used for Qwen: the synthesis-routing invariant
   "non-English ⇒ Qwen, fail loud" — fs-2/plan 162 — is unconditional across
   EVERY non-English language, independent of whether the analyze pipeline's
   quality is tuned for it; modeling Qwen as only the five analyze-supported
   languages would silently narrow that invariant for a detected-but-unsupported
   language like zh/ja, per server/src/tts/language-registry.ts + detect-language.ts).
   Coqui was originally scoped to the five analyze-supported languages; fs-59
   W4b added 'zh','ja' on top (coqui-tts/XTTS v2's language list includes
   zh-cn and ja — Task 4b.0 confirmed the install), so Coqui is now eligible
   for the CJK pair alongside Qwen. fs-70 owns opening further XTTS-capable
   languages beyond that. Kokoro/piper/gemini reflect today's de facto
   behavior: since the force-to-Qwen enforcement (Task 2) has always
   overridden every non-English character regardless of prior engine, none of
   them has ever actually rendered non-English audio in this app. */
export const ENGINE_LANGUAGE_SUPPORT: Record<TtsEngine, string[] | '*'> = {
  qwen: '*',
  coqui: ['en', 'ru', 'es', 'fr', 'de', 'zh', 'ja'],
  kokoro: ['en'],
  gemini: ['en'],
  piper: ['en'],
};

/* fs-59 W4b — Coqui/XTTS v2's own language-code table diverges from this
   app's registry code for Chinese: the registry (and every other engine)
   uses the BCP-47 primary subtag `zh`, but XTTS's `languages` list only
   contains `zh-cn` (Task 4b.0 confirmed against the installed coqui-tts
   0.27.5: `XttsConfig().languages` includes 'zh-cn', not 'zh'; Japanese is
   already `ja` in both places). Identity for every other code, including
   `ja`. This is Coqui's OWN wire-format quirk — callers must apply it only
   at the sidecar-request boundary for the Coqui engine, never to the shared
   `langCode` that feeds `expandForSpeech`/the language registry. */
export function coquiLanguageCode(bcp47: string): string {
  return bcp47 === 'zh' ? 'zh-cn' : bcp47;
}

/* fs-25 — per-quote emotion variant selection. A variant is just another
   designed Qwen voiceId, so the only synth-time lever is picking a different
   voice name; the sidecar contract is untouched.

   fs-57 / 1.7B-implies-prosody — on the 1.7B tier, delivery direction is
   carried as an `instruct` phrase to the sidecar; the voice stays the BASE
   voice (no `__emotion` suffix). Returning the base here means the sidecar
   never sees an `__emotion` key it would have to resolve separately —
   the instruct phrase IS the delivery direction for that path. */
export function pickEmotionVariantVoice(
  engine: TtsEngine,
  variants: Partial<Record<string, { name: string }>> | null | undefined,
  emotion: string | undefined,
  baseVoice: string,
  is17b?: boolean,
): string {
  /* STRICT no-op for every engine except Qwen — emotion is never read on
     Kokoro/XTTS, so a tagged chapter on those engines resolves byte-identical
     voices to today. This is the load-bearing safety gate (plan 177 invariant 3). */
  if (engine !== 'qwen') return baseVoice;
  /* 1.7B implies prosody: the delivery direction travels as an instruct phrase,
     so no __emotion variant suffix is appended on the 1.7B tier. */
  if (is17b) return baseVoice;
  if (!emotion || emotion === 'neutral') return baseVoice;
  /* srv-43 — derive the variant storage key from the (already uuid-resolved)
     base; a designed variant slot only signals PRESENCE. Missing → base. */
  return variants?.[emotion] ? `${baseVoice}__${emotion}` : baseVoice;
}

export interface VoiceLike {
  id: string;
  /** srv-43 — immutable per-voice identity (nanoid) minted at design time. */
  voiceUuid?: string;
  character?: string;
  attributes?: string[];
  /** Per-engine user-set voice overrides. The synth engine reads its own
      slot at render time; if present, the picker bypasses attribute
      inference and returns the override name directly. Absent slots fall
      through to engine-specific profile inference.

      Why a map: switching the project's TTS engine (Coqui ↔ Kokoro) used
      to lose all manual cast assignments because the old singular
      `overrideTtsVoice: { engine, name }` field was ignored when its
      engine didn't match the synth engine. With a map, each engine
      carries its own assignment and switches preserve the cast. */
  overrideTtsVoices?: Partial<
    Record<
      TtsEngine,
      {
        name: string;
        /** fs-38 Wave 1 — set when this slot's speaker is sourced from a
            voice-library entry rather than an ad-hoc per-character design. */
        libraryUuid?: string;
        /** #6601: the uuid a design of the re-voice window moved this row to. */
        designUuid?: string;
        /** Mirrors the library entry's own `provenance` at assignment time. */
        provenance?: 'designed' | 'cloned' | 'imported';
        variants?: Partial<Record<Emotion, { name: string }>>;
      }
    >
  > | null;
  /** @deprecated Legacy singular field. Read paths normalise this into
      `overrideTtsVoices` at load time (see normaliseVoiceOverrides in
      server/src/routes/voices.ts); writes always emit the plural form.
      Kept on the type so older fixtures and in-flight cast.json files
      still satisfy the type checker. */
  overrideTtsVoice?: { engine: TtsEngine; name: string } | null;
}

export interface CharacterHint {
  /** Free-text description from the analyzer. Scanned for gendered pronouns
      and common gender-coded nouns. */
  description?: string;
  /** Character's role label, e.g. "Protagonist", "Healer". Sometimes carries
      gendered terms ("Father", "Lady") so it's worth scanning. */
  role?: string;
  /** Explicit overrides from the analyzer schema (Character.gender /
      Character.ageRange). When present they bypass description scanning. */
  gender?: 'male' | 'female' | 'neutral';
  ageRange?: 'child' | 'teen' | 'adult' | 'elderly';
  /** Analyzer's 0–100 tone metrics. Used as a tiebreaker when the prose
      doesn't give us a clean gender signal. */
  tone?: { warmth?: number; pace?: number; authority?: number; emotion?: number };
  /** Real lines from the manuscript (analyzer's `evidence` quotes). When
      present, the sample-text picker uses the best-length one instead of a
      generic intro line so each character actually sounds like themselves. */
  evidence?: string[];
}

type Gender = 'male' | 'female' | 'unknown';
type Register = 'deep' | 'mid' | 'light';
type VoiceProfile =
  | 'male-deep'
  | 'male-mid'
  | 'male-light'
  | 'female-deep'
  | 'female-mid'
  | 'female-light'
  | 'narrator-warm'
  | 'narrator-cool';

/* Hand-picked from Gemini's published prebuilt voice list. Each profile gets
   two options so close-together voices in the cast don't collide; we pick
   via a stable hash of the voice id. */
export const GEMINI_PROFILE_VOICES: Record<VoiceProfile, string[]> = {
  'male-deep': ['Charon', 'Algieba'],
  'male-mid': ['Puck', 'Orus'],
  'male-light': ['Iapetus', 'Sadachbia'],
  'female-deep': ['Despina', 'Vindemiatrix'],
  'female-mid': ['Kore', 'Leda'],
  'female-light': ['Aoede', 'Callirrhoe'],
  'narrator-warm': ['Zephyr', 'Sulafat'],
  'narrator-cool': ['Algenib', 'Achernar'],
};

/* XTTS v2 baked speaker names — best-effort gender/register fits from the
   Coqui speaker manifest. Two per profile so the same hash trick spreads
   neighbouring characters apart. The user can tune this catalog after a
   listen pass; the profile inference upstream is the load-bearing part.

   Exported (vs the parallel GEMINI_PROFILE_VOICES which is module-local)
   so coqui-catalog-audit.ts can diff this against the model's actual
   speaker manifest at server startup — drift between this table and the
   model's manifest manifests as mid-chapter "index out of range in self"
   embedding-lookup errors. The auditor surfaces the drift at boot. */
export const COQUI_PROFILE_VOICES: Record<VoiceProfile, string[]> = {
  'male-deep': ['Damien Black', 'Wulf Carlevaro'],
  'male-mid': ['Aaron Dreschner', 'Viktor Menelaos'],
  'male-light': ['Andrew Chipper', 'Royston Min'],
  'female-deep': ['Brenda Stern', 'Tammie Ema'],
  'female-mid': ['Daisy Studious', 'Sofia Hellen'],
  'female-light': ['Claribel Dervla', 'Alison Dietlinde'],
  'narrator-warm': ['Ana Florence', 'Henriette Usha'],
  'narrator-cool': ['Asya Anara', 'Gracie Wise'],
};

/* Kokoro v1 baked voice names — English subset only. Voice IDs are
   prefixed `af_` (American female), `am_` (American male), `bf_`
   (British female), and `bm_` (British male). Selection criteria:
   surface high-quality narration voices first, spread across gender x
   register so the profile inference upstream picks distinguishable
   choices for neighbouring characters. The sidecar's English-only
   filter (KokoroEngine.ENGLISH_VOICE_PREFIXES) keeps this table aligned
   with what /speakers actually returns; auditEngineCatalog flags any
   drift between the two. */
export const KOKORO_PROFILE_VOICES: Record<VoiceProfile, string[]> = {
  'male-deep': ['am_onyx', 'bm_george'],
  'male-mid': ['am_michael', 'am_adam'],
  'male-light': ['am_eric', 'am_liam'],
  'female-deep': ['af_sarah', 'bf_emma'],
  'female-mid': ['af_bella', 'af_jessica'],
  'female-light': ['af_nicole', 'af_aoede'],
  'narrator-warm': ['af_heart', 'af_kore'],
  'narrator-cool': ['af_alloy', 'af_river'],
};

/* Profile-coded labels for the Kokoro catalog — same shape as
   COQUI_VOICE_DESCRIPTIONS (Kokoro doesn't publish personality
   descriptors either). The accent suffix (`US` / `UK`) is the one piece
   of information beyond gender/register that's actually visible in the
   voice ID, so we surface it. */
export const KOKORO_VOICE_DESCRIPTIONS: Record<string, string> = {
  am_onyx: 'Deep · Male · US',
  bm_george: 'Deep · Male · UK',
  am_michael: 'Mid · Male · US',
  am_adam: 'Mid · Male · US',
  am_eric: 'Light · Male · US',
  am_liam: 'Light · Male · US',
  af_sarah: 'Deep · Female · US',
  bf_emma: 'Deep · Female · UK',
  af_bella: 'Mid · Female · US',
  af_jessica: 'Mid · Female · US',
  af_nicole: 'Light · Female · US',
  af_aoede: 'Light · Female · US',
  af_heart: 'Warm narrator · US',
  af_kore: 'Warm narrator · US',
  af_alloy: 'Cool narrator · US',
  af_river: 'Cool narrator · US',
};

/* Public personality labels for Gemini's 30 prebuilt voices, as published in
   https://ai.google.dev/gemini-api/docs/speech-generation#voices. */
export const GEMINI_VOICE_DESCRIPTIONS: Record<string, string> = {
  Zephyr: 'Bright',
  Puck: 'Upbeat',
  Charon: 'Informative',
  Kore: 'Firm',
  Fenrir: 'Excitable',
  Leda: 'Youthful',
  Orus: 'Firm',
  Aoede: 'Breezy',
  Callirrhoe: 'Easy-going',
  Autonoe: 'Bright',
  Enceladus: 'Breathy',
  Iapetus: 'Clear',
  Umbriel: 'Easy-going',
  Algieba: 'Smooth',
  Despina: 'Smooth',
  Erinome: 'Clear',
  Algenib: 'Gravelly',
  Rasalgethi: 'Informative',
  Laomedeia: 'Upbeat',
  Achernar: 'Soft',
  Alnilam: 'Firm',
  Schedar: 'Even',
  Gacrux: 'Mature',
  Pulcherrima: 'Forward',
  Achird: 'Friendly',
  Zubenelgenubi: 'Casual',
  Vindemiatrix: 'Gentle',
  Sadachbia: 'Lively',
  Sadaltager: 'Knowledgeable',
  Sulafat: 'Warm',
};

/* Profile-coded labels for the XTTS catalog. Coqui doesn't publish
   personality descriptors so we synthesise one from the profile (engine-aware
   labels keep the cast view honest about what the user will actually hear). */
export const COQUI_VOICE_DESCRIPTIONS: Record<string, string> = {
  'Damien Black': 'Deep · Male',
  'Wulf Carlevaro': 'Deep · Male',
  'Aaron Dreschner': 'Mid · Male',
  'Viktor Menelaos': 'Mid · Male',
  'Andrew Chipper': 'Light · Male',
  'Royston Min': 'Light · Male',
  'Brenda Stern': 'Deep · Female',
  'Tammie Ema': 'Deep · Female',
  'Daisy Studious': 'Mid · Female',
  'Sofia Hellen': 'Mid · Female',
  'Claribel Dervla': 'Light · Female',
  'Alison Dietlinde': 'Light · Female',
  'Ana Florence': 'Warm narrator',
  'Henriette Usha': 'Warm narrator',
  'Asya Anara': 'Cool narrator',
  'Gracie Wise': 'Cool narrator',
};

export interface TtsVoiceAssignment {
  provider: TtsEngine;
  name: string;
  description: string;
}

/** Engine-aware: returns the prebuilt voice name (no description). Callers
    inside the synth pipeline only need the name; the UI-facing
    resolveVoiceAssignment wraps this with the description.

    Override resolution order:
    1. `overrideTtsVoices[engine].name` if set (and non-empty) → return
       it verbatim. This is the per-engine slot — each character can
       carry independent assignments for every engine.
    2. Legacy `overrideTtsVoice` if it matches the engine → return its
       name. Kept so cast.json files written by older clients still
       resolve correctly until they're re-saved through the normaliser.
    3. Profile inference against this engine's catalog. */
export function pickVoiceForEngine(
  engine: TtsEngine,
  voice: VoiceLike,
  hint?: CharacterHint,
): string {
  /* srv-43 — Qwen is bespoke (no catalog). A designed voice resolves to its
     STORAGE key, not the human display name: qwen-<voiceUuid> when a uuid was
     minted (post-srv-43), else the stored name (legacy fallback). Undesigned
     → '' (cast view shows "no voice designed yet"). Handle before the generic
     slot return so the uuid path wins. */
  if (engine === 'qwen') {
    /* Review I-3 — an explicit voice-library assignment wins outright, and
       must be checked BEFORE the `designedName` empty-string early-return
       below: a qwen slot can legitimately carry a `libraryUuid` +
       `provenance:'cloned'` with an empty/missing `name` (data drift — this
       branch's own assign route always writes `name` today, but nothing
       else in the type guarantees it). Falling through to `!designedName ->
       ''` in that case would resolve a cloned character to "no voice
       designed", which `needsFallback` (synthesise-chapter.ts) then reads as
       silent permission to substitute a Kokoro voice for a real person's
       clone — exactly the never-substitute invariant this feature exists to
       hold. The slot's libraryUuid IS the storage key, not something to
       re-derive from the character's own voiceUuid/id via qwenStorageKey. */
    const qwenSlot = voice.overrideTtsVoices?.qwen;
    if (qwenSlot?.libraryUuid) return `qwen-${qwenSlot.libraryUuid}`;
    /* Preserve the legacy singular `overrideTtsVoice` fallback too — a qwen
       voice carrying only the un-normalised singular field must still count as
       designed (matches the generic path's behavior). */
    const designedName =
      qwenSlot?.name ??
      (voice.overrideTtsVoice?.engine === 'qwen' ? voice.overrideTtsVoice.name : undefined);
    if (!designedName) return '';
    return qwenStorageKey(voice, voice.id);
  }

  /* fs-38 Wave 3c Task 16 [ADV-H3] — a clone-capable engine's slot carrying
     a libraryUuid (provenance 'cloned' OR 'designed' — resolution is
     identical for both; see libraryVoiceForEngine) resolves to its storage
     key BEFORE the generic name lookup below. Must run before `slotName`
     and the legacy singular fallback — both would otherwise return the
     human-readable `name` instead of the xtts-<uuid> storage key, silently
     routing a real person's clone (or a designed voice-library assignment)
     through the catalog. Only 'coqui' can actually reach this point today
     (qwen returns above), but the check is written against
     `isCloneEngine` rather than `engine === 'coqui'` so the intent stays
     honest if a future clone-capable engine ever lands in this generic
     path.

     Contrast with the qwen branch above: that one resolves on libraryUuid
     presence ALONE, no provenance check (Wave 3b2, review finding I-3) —
     a deliberate, narrower exception for a designed-but-not-yet-cloned
     qwen voice whose `name` can legitimately be blank. Coqui carries no
     such history — this is new code — so it holds the full validated
     contract from day one: libraryVoiceForEngine requires `provenance` in
     {cloned, designed}, so a slot with a bare libraryUuid and no
     provenance at all (legacy drift, [DELTA-M2]) is left unchanged and
     falls through to the generic name lookup below. */
  if (isCloneEngine(engine)) {
    const libVoice = libraryVoiceForEngine(voice, engine);
    if (libVoice) return cloneStorageKey(engine, libVoice.libraryUuid);
  }

  const slotName = voice.overrideTtsVoices?.[engine]?.name;
  if (slotName) return slotName;
  if (
    voice.overrideTtsVoice &&
    voice.overrideTtsVoice.engine === engine &&
    voice.overrideTtsVoice.name
  ) {
    return voice.overrideTtsVoice.name;
  }
  const profile = inferProfile(voice, hint);
  const table = catalogForEngine(engine);
  const options = table[profile];
  const idx = stableHash(voice.id) % options.length;
  return options[idx];
}

/** Convenience wrapper: pick a voice and wrap it with its descriptor for the
    cast view. Engine is required — there's no single "right" voice without
    knowing which engine will run the synth. */
export function resolveVoiceAssignment(
  engine: TtsEngine,
  voice: VoiceLike,
  hint?: CharacterHint,
): TtsVoiceAssignment {
  const name = pickVoiceForEngine(engine, voice, hint);
  return {
    provider: engine,
    name,
    description: describeVoice(engine, name),
  };
}

function catalogForEngine(engine: TtsEngine): Record<VoiceProfile, string[]> {
  if (engine === 'coqui') return COQUI_PROFILE_VOICES;
  if (engine === 'kokoro') return KOKORO_PROFILE_VOICES;
  if (engine === 'gemini') return GEMINI_PROFILE_VOICES;
  /* Piper falls back to Coqui until/unless its own table lands — keeps
     the picker total over the TtsEngine union without forcing inferred
     voices that don't exist in Piper's manifest. */
  return COQUI_PROFILE_VOICES;
}

export function describeVoice(engine: TtsEngine, name: string): string {
  if (engine === 'gemini') return GEMINI_VOICE_DESCRIPTIONS[name] ?? 'Prebuilt voice';
  if (engine === 'coqui') return COQUI_VOICE_DESCRIPTIONS[name] ?? 'Local voice';
  if (engine === 'kokoro') return KOKORO_VOICE_DESCRIPTIONS[name] ?? 'Local voice';
  /* Qwen voices are designed bespoke per character — no static descriptor
     table. An empty name means none has been designed yet. */
  if (engine === 'qwen') return name ? 'Designed voice' : 'No voice designed yet';
  return 'Local voice';
}

function inferProfile(voice: VoiceLike, hint?: CharacterHint): VoiceProfile {
  /* Narrator is its own bucket — *unless* the user explicitly chose Male
     or Female in the profile drawer, in which case the dropdown wins and
     we route through the regular gender×register pipeline. Neutral keeps
     the narrator behaviour (regular pipeline lands there too for unknown
     gender). Match by id or by name so generated and library voices both
     resolve here. */
  const isNarrator =
    NARRATOR_CHARACTER_IDS.includes(voice.id) ||
    (voice.character ?? '').toLowerCase() === 'narrator';
  const isExplicitlyGendered = hint?.gender === 'male' || hint?.gender === 'female';
  if (isNarrator && !isExplicitlyGendered) {
    /* Warm narrator (high warmth + low authority) vs cool narrator
       (high authority + low emotion). */
    const t = hint?.tone;
    if (t && (t.warmth ?? 50) >= 55 && (t.authority ?? 50) <= 75) return 'narrator-warm';
    return 'narrator-cool';
  }

  const gender = inferGender(voice, hint);
  const register = inferRegister(voice, hint);

  if (gender === 'male')
    return register === 'deep' ? 'male-deep' : register === 'light' ? 'male-light' : 'male-mid';
  if (gender === 'female')
    return register === 'deep'
      ? 'female-deep'
      : register === 'light'
        ? 'female-light'
        : 'female-mid';

  /* Unknown gender — use tone as a soft signal, otherwise fall back to a
     narrator voice (which is safer than always picking the same neutral). */
  const t = hint?.tone;
  if (t && (t.warmth ?? 50) >= 60) return 'narrator-warm';
  return 'narrator-cool';
}

function inferGender(voice: VoiceLike, hint?: CharacterHint): Gender {
  /* 0) Explicit override from the analyzer — bypass everything else. */
  if (hint?.gender === 'male') return 'male';
  if (hint?.gender === 'female') return 'female';
  if (hint?.gender === 'neutral') return 'unknown';

  /* 1) Explicit attribute tags — but use word boundaries so "Female"
     doesn't accidentally match "male". */
  const attrs = (voice.attributes ?? []).map((a) => a.toLowerCase());
  if (attrs.some((a) => MATCH_FEMALE_WORD.test(a))) return 'female';
  if (attrs.some((a) => MATCH_MALE_WORD.test(a))) return 'male';

  /* 2) Prose description — count gendered pronoun hits. Strong signal
     because the analyzer's description always refers to the character
     by their pronouns. */
  const text = `${hint?.description ?? ''} ${hint?.role ?? ''}`;
  if (!text.trim()) return 'unknown';
  const maleHits = countWordHits(text, MALE_TOKENS);
  const femaleHits = countWordHits(text, FEMALE_TOKENS);
  if (maleHits === 0 && femaleHits === 0) return 'unknown';
  if (maleHits >= femaleHits + 2) return 'male';
  if (femaleHits >= maleHits + 2) return 'female';
  /* Close call — go with whichever has more hits, else unknown. */
  if (maleHits > femaleHits) return 'male';
  if (femaleHits > maleHits) return 'female';
  return 'unknown';
}

function inferRegister(voice: VoiceLike, hint?: CharacterHint): Register {
  /* Coarse age → register mapping. Children and teens get a lighter voice;
     elderly characters get a deeper one. Adult is mid. */
  if (hint?.ageRange === 'child' || hint?.ageRange === 'teen') return 'light';
  if (hint?.ageRange === 'elderly') return 'deep';

  const attrs = (voice.attributes ?? []).map((a) => a.toLowerCase());
  if (attrs.some((a) => /\b(bass|baritone|deep|gravelly|growl)\b/.test(a))) return 'deep';
  if (attrs.some((a) => /\b(soprano|treble|tenor|light|high|squeak)\b/.test(a))) return 'light';

  /* Tone fallback: high authority + low pace ≈ deep register; high emotion
     + high pace ≈ light register. */
  const t = hint?.tone;
  if (t) {
    if ((t.authority ?? 50) >= 75 && (t.pace ?? 50) <= 50) return 'deep';
    if ((t.emotion ?? 50) >= 70 && (t.pace ?? 50) >= 60) return 'light';
  }
  return 'mid';
}

/* Use \b word boundaries so "female" doesn't match the substring inside
   "male" and vice versa. Lowercased input. */
const MATCH_MALE_WORD = /\b(male|man|boy|gentleman|sir|mr|mister)\b/;
const MATCH_FEMALE_WORD = /\b(female|woman|girl|lady|miss|mrs|ms|madam)\b/;

const MALE_TOKENS = [
  'he',
  'him',
  'his',
  'himself',
  'mr',
  'mister',
  'sir',
  'father',
  'son',
  'brother',
  'uncle',
  'nephew',
  'man',
  'boy',
  'guy',
  'gentleman',
  'king',
  'prince',
  'lord',
  'duke',
];
const FEMALE_TOKENS = [
  'she',
  'her',
  'hers',
  'herself',
  'mrs',
  'ms',
  'miss',
  'madam',
  'mother',
  'daughter',
  'sister',
  'aunt',
  'niece',
  'woman',
  'girl',
  'gal',
  'lady',
  'queen',
  'princess',
  'duchess',
];

function countWordHits(text: string, tokens: string[]): number {
  const lc = text.toLowerCase();
  let total = 0;
  for (const tok of tokens) {
    const re = new RegExp(`\\b${tok}\\b`, 'g');
    const matches = lc.match(re);
    if (matches) total += matches.length;
  }
  return total;
}

/* Tiny deterministic string hash — DJB2. Enough to distribute IDs across
   the 2-option buckets without pulling in crypto. */
function stableHash(s: string): number {
  let h = 5381;
  // Constant loop bound (ids are far under 4096) so the iteration count never
  // derives from a request-controlled length.
  const n = Math.min(s.length, 4096);
  for (let i = 0; i < n; i++) {
    h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}

/* Static self-consistency report for an engine's catalog. Catches the
   "wrong voices used for wrong models" class of bug at its source: the
   PROFILE_VOICES table and the VOICE_DESCRIPTIONS table for each engine
   are supposed to stay in lockstep (every routed voice has a description,
   every described voice is plausibly routable), but nothing enforces it.
   When they drift, the cast view shows a voice that the picker will
   never actually choose, or the picker chooses a voice with no
   description in the UI. Pure function — call it at startup, log the
   result, or fail tests on it. */
export interface CatalogConsistency {
  engine: TtsEngine;
  /** Names referenced in PROFILE_VOICES but missing from VOICE_DESCRIPTIONS —
      the picker can choose them but the cast view has no label for them. */
  missingDescriptions: string[];
  /** Names described but never routed — orphan entries in the
      DESCRIPTIONS table that nothing in PROFILE_VOICES points at. Not
      load-bearing for synthesis, but a signal the table is stale. */
  unrouted: string[];
  /** Total names listed by PROFILE_VOICES (deduped across profiles). */
  routedCount: number;
}

export function auditEngineCatalog(engine: TtsEngine): CatalogConsistency {
  /* Qwen has no static catalog to audit — its voices are designed bespoke per
     character at runtime (plan 108). Nothing to diff; report an empty audit. */
  if (engine === 'qwen') {
    return { engine, missingDescriptions: [], unrouted: [], routedCount: 0 };
  }
  const profiles =
    engine === 'gemini'
      ? GEMINI_PROFILE_VOICES
      : engine === 'coqui'
        ? COQUI_PROFILE_VOICES
        : engine === 'kokoro'
          ? KOKORO_PROFILE_VOICES
          : COQUI_PROFILE_VOICES; // piper still shares Coqui's table (see catalogForEngine)
  const descriptions =
    engine === 'gemini'
      ? GEMINI_VOICE_DESCRIPTIONS
      : engine === 'coqui'
        ? COQUI_VOICE_DESCRIPTIONS
        : engine === 'kokoro'
          ? KOKORO_VOICE_DESCRIPTIONS
          : COQUI_VOICE_DESCRIPTIONS;

  const routed = new Set<string>();
  for (const opts of Object.values(profiles)) {
    for (const n of opts) routed.add(n);
  }
  const described = new Set(Object.keys(descriptions));

  const missingDescriptions = [...routed].filter((n) => !described.has(n)).sort();
  const unrouted = [...described].filter((n) => !routed.has(n)).sort();
  return {
    engine,
    missingDescriptions,
    unrouted,
    routedCount: routed.size,
  };
}

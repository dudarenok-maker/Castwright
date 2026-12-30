import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../workspace/user-settings.js', () => ({
  readConfigOverrides: vi.fn(() => ({})),
}));

vi.mock('../gpu/gpu-device-list-state.js', () => ({
  getLastKnownGpuDevices: vi.fn(() => []),
}));

import {
  resolveKnob,
  resolveKnobForSidecarEnv,
  coerceAndValidate,
  configValue,
  isEnvValueRejected,
  envCleanupCandidateKeysFromFileContent,
} from './resolver.js';
import { getKnob } from './registry.js';
import * as us from '../workspace/user-settings.js';
import * as gds from '../gpu/gpu-device-list-state.js';

const KEY = 'analyzer.stage2.minCoverage'; // number, env STAGE2_MIN_COVERAGE, default 0.6

describe('resolver precedence', () => {
  beforeEach(() => {
    delete process.env.STAGE2_MIN_COVERAGE;
    (us.readConfigOverrides as any).mockReturnValue({});
  });

  it('falls back to shipped default', () => {
    const s = resolveKnob(getKnob(KEY)!);
    expect(s).toMatchObject({ effective: 0.6, source: 'default', locked: false, overridden: false });
  });

  it('app override beats default', () => {
    (us.readConfigOverrides as any).mockReturnValue({ [KEY]: 0.55 });
    const s = resolveKnob(getKnob(KEY)!);
    expect(s).toMatchObject({ effective: 0.55, source: 'override', locked: false, overridden: true });
  });

  it('env beats override and locks', () => {
    (us.readConfigOverrides as any).mockReturnValue({ [KEY]: 0.55 });
    process.env.STAGE2_MIN_COVERAGE = '0.7';
    const s = resolveKnob(getKnob(KEY)!);
    expect(s).toMatchObject({ effective: 0.7, source: 'env', locked: true, overridden: false });
  });

  it('coerceAndValidate enforces type and range', () => {
    const knob = getKnob(KEY)!;
    expect(coerceAndValidate(knob, '0.5')).toEqual({ ok: true, value: 0.5 });
    expect(coerceAndValidate(knob, '2').ok).toBe(false); // > max 1
    expect(coerceAndValidate(knob, 'nope').ok).toBe(false);
  });

  it('an invalid env value is ignored — falls through to override/default', () => {
    (us.readConfigOverrides as any).mockReturnValue({ [KEY]: 0.55 });
    process.env.STAGE2_MIN_COVERAGE = 'not-a-number';
    const s = resolveKnob(getKnob(KEY)!);
    expect(s).toMatchObject({ effective: 0.55, source: 'override', locked: false });
  });

  it('coerces boolean env values', () => {
    const knob = getKnob('qa.asr.enabled')!; // boolean, env SEG_ASR_ENABLED
    expect(coerceAndValidate(knob, 'true')).toEqual({ ok: true, value: true });
    expect(coerceAndValidate(knob, '1')).toEqual({ ok: true, value: true });
    expect(coerceAndValidate(knob, 'off')).toEqual({ ok: true, value: false });
    expect(coerceAndValidate(knob, 'maybe').ok).toBe(false);
  });

  it('validates enum options', () => {
    // tts.accelerator stays an enum exemplar (tts.coqui.device widened to string in Wave 1)
    expect(coerceAndValidate(getKnob('tts.accelerator')!, 'nvidia')).toEqual({ ok: true, value: 'nvidia' });
    expect(coerceAndValidate(getKnob('tts.accelerator')!, 'tpu').ok).toBe(false);
  });

  it('configValue throws on an unknown key', () => {
    expect(() => configValue('no.such.knob')).toThrow(/unknown config key/);
  });

  // #2180 correction 1 — qa.asr.device is free-form `type: 'string'` with no
  // `options` array, so `cuda`, `cuda:1`, and a typo like `cuda1` were all
  // equally "valid" at the coercion layer. Constrained to
  // cpu | auto | cuda | cuda:<n> via a new general `pattern` capability on
  // the knob shape (coerceAndValidate's string/default case). Unchanged by
  // #2224 — a widening attempt was tried and reverted; see the dedicated
  // grammar suite below for why.
  it('qa.asr.device is constrained to cpu | auto | cuda | cuda:<n> via a pattern', () => {
    const knob = getKnob('qa.asr.device')!;
    expect(coerceAndValidate(knob, 'cpu')).toEqual({ ok: true, value: 'cpu' });
    expect(coerceAndValidate(knob, 'auto')).toEqual({ ok: true, value: 'auto' });
    expect(coerceAndValidate(knob, 'cuda')).toEqual({ ok: true, value: 'cuda' });
    expect(coerceAndValidate(knob, 'cuda:1')).toEqual({ ok: true, value: 'cuda:1' });
    expect(coerceAndValidate(knob, 'CUDA:1')).toEqual({ ok: true, value: 'CUDA:1' }); // case-insensitive
    expect(coerceAndValidate(knob, 'cuda1').ok).toBe(false); // the typo shape named in the decision comment
    expect(coerceAndValidate(knob, 'gpu').ok).toBe(false);
  });

  /* #2224 — a pass in this same review round widened this pattern to also
     accept "mps"/"rocm", reasoning from `_engine_env_pin`'s
     `fam in ("cuda","rocm")` check (main.py:3905) that main.py treats them
     as first-class INPUT device families. That reasoning was wrong and was
     reverted (checked directly against main.py, not merely asserted) — this
     suite pins the CORRECTED grammar and asserts the wrongly-widened forms
     are REJECTED, so the same mistake can't quietly land again:
       - "rocm" is a DERIVED REPORTING label, never a valid OPERATOR input.
         On AMD, HIP aliases the CUDA API, so the runtime device string an
         operator must actually set is STILL "cuda"/"cuda:<n>" —
         `_torch_is_hip` (main.py:10217) and `_normalize_device_family`
         (main.py:10241) exist specifically to re-label an ALREADY-"cuda"
         value as "rocm" for honest reporting after the fact
         (`scripts/accelerator-profile.mjs`'s `runtimeBackend` doc comment:
         "we REPORT 'rocm' for honesty; the sidecar still uses
         device='cuda'"). This pattern is therefore still correct as-is.
         **Corrected (#2813, PR #2835 review):** the paragraph that used to
         follow this one claimed nothing upstream of `_parse_device` ever
         PRODUCES family "rocm" from a real input, so the `in
         ("cuda","rocm")` checks scattered through main.py were unreachable
         dead code. They are not — #2813 is direct proof: the VRAM-ledger
         admission layer (`PlacementController.admit()`) hands engines an
         admitted device key built from `probe_capacity()`'s own `kind`
         field, which genuinely IS "rocm:N" on a ROCm/HIP box
         (main.py:4041's `kind = "rocm" if _cuda_is_rocm() else "cuda"`,
         :4050) — a real, internal producer this validated ENV KNOB never
         sees, but every engine's cold-load path does. Before #2813, that
         "rocm:N" reached torch/CTranslate2/speechbrain unconverted and
         crashed every GPU engine load on a real AMD box (`SPK_DEVICE=rocm`
         hit `EncoderClassifier(run_opts={"device":"rocm"})` -> RuntimeError,
         with `SpeakerEngine.ensure_loaded`'s demote-to-cpu path gated on
         family=="cuda" (main.py:8571-8576) so it hit `else: raise` with NO
         fallback — every `/embed` 500s; `ASR_DEVICE=rocm` crashed
         `WhisperModel(device="rocm")` the same way, since CTranslate2 has
         no "rocm" device at all) — #2813 fixed the class by converting it
         to "cuda:N" at every consumer via the shared
         `_normalise_rocm_device_key` helper, and fixed the reverse mismatch
         (an operator's validated "cuda:N" pin never matching the ledger's
         own "rocm:N" candidate keys, permanent `noCapacity`) by re-tagging
         `_engine_env_pin`'s/`_is_resident`'s output via the shared
         `_report_rocm_device_key` helper. This knob's OWN pattern needed no
         change either way — the fix lives entirely sidecar-side, not in
         what an operator is allowed to type here, which is exactly why this
         suite's assertions below are unaffected by #2813 and still pin the
         correct, unwidened grammar.
       - "mps" IS a real torch device (Apple Silicon), but only for
         PyTorch-backed engines. CTranslate2 (Whisper's backend) has no
         Metal/MPS backend, so `ASR_DEVICE=mps` would crash `WhisperModel
         (device="mps")` outright — a NET REGRESSION versus the unwidened
         pattern, which rejected "mps" and fell back to a working cpu
         default. Deliberately not added to qa.speaker.device either, even
         though torch/speechbrain genuinely accept "mps" there — that is a
         separate design decision (`pair-rules.ts`'s `asrDeviceFamily` and
         its compute-type pairing, help text, `.env.example`), out of scope
         for this delta. */
  describe('qa.asr.device / qa.speaker.device grammar (#2180, corrected by #2224)', () => {
    const KNOBS = ['qa.asr.device', 'qa.speaker.device'] as const;

    it.each(KNOBS)('%s accepts cpu | auto | cuda | cuda:<n> — the only forms main.py can actually place', (key) => {
      const knob = getKnob(key)!;
      expect(coerceAndValidate(knob, 'cpu')).toEqual({ ok: true, value: 'cpu' });
      expect(coerceAndValidate(knob, 'auto')).toEqual({ ok: true, value: 'auto' });
      expect(coerceAndValidate(knob, 'cuda')).toEqual({ ok: true, value: 'cuda' });
      expect(coerceAndValidate(knob, 'cuda:1')).toEqual({ ok: true, value: 'cuda:1' });
      expect(coerceAndValidate(knob, 'CUDA:1')).toEqual({ ok: true, value: 'CUDA:1' }); // case-insensitive
    });

    it.each(KNOBS)('%s still rejects a genuinely malformed value — the pattern exists to catch typos, not to accept everything', (key) => {
      const knob = getKnob(key)!;
      expect(coerceAndValidate(knob, 'cuda1').ok).toBe(false); // the original #2207 typo case
      expect(coerceAndValidate(knob, 'gpu').ok).toBe(false);
    });

    it.each(KNOBS)('%s rejects "mps" — CTranslate2/speechbrain-on-rocm cannot actually place it; accepting it was a regression, reverted', (key) => {
      const knob = getKnob(key)!;
      expect(coerceAndValidate(knob, 'mps').ok).toBe(false);
      expect(coerceAndValidate(knob, 'MPS').ok).toBe(false);
    });

    it.each(KNOBS)('%s rejects bare "rocm" — it is a DERIVED reporting label (main.py:10217, :10241), never a valid OPERATOR input; the AMD device string an operator sets is still "cuda"', (key) => {
      const knob = getKnob(key)!;
      expect(coerceAndValidate(knob, 'rocm').ok).toBe(false);
      expect(coerceAndValidate(knob, 'ROCM').ok).toBe(false);
    });

    it.each(KNOBS)('%s rejects an indexed rocm pin ("rocm:1")', (key) => {
      const knob = getKnob(key)!;
      expect(coerceAndValidate(knob, 'rocm:1').ok).toBe(false);
    });

    it.each(KNOBS)('%s rejects a cuda-uuid pin — WhisperEngine/SpeakerEngine read the raw env var directly, bypassing uuid resolution', (key) => {
      // Unlike tts.coqui.device/tts.kokoro.device/tts.qwen.device (type:
      // 'device', whose engine constructors read via `_read_device_env`,
      // which DOES resolve a "cuda-uuid:<uuid>" pin, main.py:3341-3352),
      // WhisperEngine/SpeakerEngine read `os.environ.get("ASR_DEVICE"/
      // "SPK_DEVICE", "cpu")` directly at construction (main.py:7148, :7488)
      // — the resolving reader is used only by `_engine_env_pin`, which
      // feeds the capacity ledger's PIN METADATA, not actual device
      // placement. A uuid form would resolve correctly for capacity
      // bookkeeping and WRONGLY for where the model actually loads, so it's
      // excluded — consistent with these two knobs being `type: 'string'`,
      // not `type: 'device'` (only 'device' knobs get resolveKnobInner's
      // uuid-reconcile branch).
      const knob = getKnob(key)!;
      expect(coerceAndValidate(knob, 'cuda-uuid:GPU-1').ok).toBe(false);
    });
  });

  /* Independent review of PR #2205, finding F4 — coerceAndValidate matched
     the pattern against s.trim() but returned the UNTRIMMED raw string, so
     '  CUDA:1  ' passed validation (the trimmed form matches the pattern)
     yet persisted — and reached the sidecar's spawn env — with its
     whitespace intact. The persisted/returned value must be the same
     trimmed form the pattern was actually checked against. */
  it('trims a pattern-matched string knob value before returning it (persisted value has no stray whitespace)', () => {
    const knob = getKnob('qa.asr.device')!;
    expect(coerceAndValidate(knob, '  cuda:1  ')).toEqual({ ok: true, value: 'cuda:1' });
    expect(coerceAndValidate(knob, '  CUDA:1  ')).toEqual({ ok: true, value: 'CUDA:1' }); // trims, keeps case
    expect(coerceAndValidate(knob, '\tcpu\n')).toEqual({ ok: true, value: 'cpu' });
  });

  it('a pattern-less string knob now trims CRLF/whitespace (was: kept historical no-trim)', () => {
    const knob = getKnob('qa.asr.model')!; // free-form string, no pattern
    // Trailing \r from CRLF .env files is now trimmed
    expect(coerceAndValidate(knob, 'base\r')).toEqual({ ok: true, value: 'base' });
    expect(coerceAndValidate(knob, '  base  ')).toEqual({ ok: true, value: 'base' });
    expect(coerceAndValidate(knob, '  base\r')).toEqual({ ok: true, value: 'base' });
  });

  it('an enum knob trims CRLF/whitespace before matching allowed options', () => {
    const knob = getKnob('tts.accelerator')!; // enum, options: 'nvidia' | 'cpu'
    // Enum values with trailing \r or surrounding whitespace now match correctly
    expect(coerceAndValidate(knob, 'nvidia\r')).toEqual({ ok: true, value: 'nvidia' });
    expect(coerceAndValidate(knob, '  nvidia  ')).toEqual({ ok: true, value: 'nvidia' });
    expect(coerceAndValidate(knob, '  nvidia\r')).toEqual({ ok: true, value: 'nvidia' });
    expect(coerceAndValidate(knob, 'cpu\r')).toEqual({ ok: true, value: 'cpu' });
  });
});

/* Independent review of PR #2219, finding F6 — isEnvValueRejected (consumed
   by buildSidecarEnv, #2207) had no direct unit test; its null/empty/
   whitespace/falsy-but-valid edges were unpinned.

   Two categories, deliberately kept separate:
   (1) a legitimately falsy PARSED value (boolean `false`, numeric `0`) must
       not misfire the `parseEnv(...) == null` check — `==null` only matches
       null/undefined in JS, not other falsy values, but that correctness
       is exactly the kind of thing a later "simplify this to `!v`" edit
       could silently break, so it's pinned here explicitly.
   (2) a blank/whitespace-only RAW value is a SEPARATE case, decided by
       finding F3 in the same review round: resolveKnobInner already treats
       blank identically to "no env var at all" (falls through to override/
       default without validating or warning), so isEnvValueRejected now
       returns true for it too — the same thesis this whole predicate is
       built on (the resolver didn't use the ambient text, so a consumer
       forwarding it verbatim disagrees with the resolver either way).
       NOTE: this supersedes the review's own F6 wording ("false, 0 and ''
       must NOT read as rejected") for the '' case specifically — after F3,
       a blank raw ('' or whitespace) DOES read as rejected. Category (1)'s
       "false, 0" guidance stands unchanged; the '' third of that list is
       the part F3 overrides, and this suite tests the current, F3-
       authorized behaviour rather than the pre-F3 wording. */
describe('isEnvValueRejected (independent review of PR #2219, F6)', () => {
  const NUM_KEY = 'analyzer.stage2.minCoverage'; // number, min 0 max 1, env STAGE2_MIN_COVERAGE
  const BOOL_KEY = 'qa.asr.enabled'; // boolean, env SEG_ASR_ENABLED

  beforeEach(() => {
    delete process.env.STAGE2_MIN_COVERAGE;
    delete process.env.SEG_ASR_ENABLED;
  });

  it('no ambient env var at all (undefined) is not rejected', () => {
    expect(isEnvValueRejected(getKnob(NUM_KEY)!)).toBe(false);
  });

  it('a knob with no `env` name at all (a prompt knob, env: "") is never rejected', () => {
    expect(isEnvValueRejected(getKnob('prompt.castDetection')!)).toBe(false);
  });

  it('an empty-string ambient value IS rejected (F3 — treated the same as unset by the resolver)', () => {
    process.env.STAGE2_MIN_COVERAGE = '';
    expect(isEnvValueRejected(getKnob(NUM_KEY)!)).toBe(true);
  });

  it('a whitespace-only ambient value IS rejected (F3 — same reasoning as empty-string)', () => {
    process.env.STAGE2_MIN_COVERAGE = '   ';
    expect(isEnvValueRejected(getKnob(NUM_KEY)!)).toBe(true);
  });

  it('a falsy-but-VALID numeric value ("0") is not rejected', () => {
    process.env.STAGE2_MIN_COVERAGE = '0'; // within [0,1] — a genuinely valid value
    expect(isEnvValueRejected(getKnob(NUM_KEY)!)).toBe(false);
  });

  it('a falsy-but-VALID boolean value ("false") is not rejected', () => {
    process.env.SEG_ASR_ENABLED = 'false';
    expect(isEnvValueRejected(getKnob(BOOL_KEY)!)).toBe(false);
  });

  it('an out-of-range value IS rejected', () => {
    process.env.STAGE2_MIN_COVERAGE = '2'; // > max 1
    expect(isEnvValueRejected(getKnob(NUM_KEY)!)).toBe(true);
  });

  it('a genuinely valid non-falsy value is not rejected', () => {
    process.env.STAGE2_MIN_COVERAGE = '0.7';
    expect(isEnvValueRejected(getKnob(NUM_KEY)!)).toBe(false);
  });
});

describe('resolveKnob — device UUID reconcile (Plan 2 §2.1)', () => {
  beforeEach(() => {
    (gds.getLastKnownGpuDevices as any).mockReturnValue([]);
  });

  it('translates a stored cuda-uuid override back to cuda:N when the card is currently visible', () => {
    (us.readConfigOverrides as any).mockReturnValue({ 'tts.qwen.device': 'cuda-uuid:GPU-1' });
    (gds.getLastKnownGpuDevices as any).mockReturnValue([{ uuid: 'GPU-1', idx: 1 }]);
    const st = resolveKnob(getKnob('tts.qwen.device')!);
    expect(st.effective).toBe('cuda:1');
    expect(st.staleReason).toBeUndefined();
  });

  it('flags uuid_unresolved when the stored uuid matches no currently-visible card', () => {
    (us.readConfigOverrides as any).mockReturnValue({ 'tts.qwen.device': 'cuda-uuid:GONE' });
    (gds.getLastKnownGpuDevices as any).mockReturnValue([]);
    const st = resolveKnob(getKnob('tts.qwen.device')!);
    expect(st.staleReason).toBe('uuid_unresolved');
  });
});

describe('resolveKnobForSidecarEnv — deliberately does NOT reconcile (#1857)', () => {
  beforeEach(() => {
    (gds.getLastKnownGpuDevices as any).mockReturnValue([]);
    (us.readConfigOverrides as any).mockReturnValue({});
    delete process.env.QWEN_DEVICE;
  });

  /* The sidecar resolves 'cuda-uuid:' itself against LIVE enumeration on every
     spawn (main.py:1873 _read_device_env). Handing it a pre-translated index
     instead freezes a mapping that buildOpts re-emits on every respawn, which a
     vanished or renumbered card can no longer correct. So this entry point must
     emit the uuid form even when the cache COULD translate it. */
  it('passes a cuda-uuid override through even when the card IS visible', () => {
    (us.readConfigOverrides as any).mockReturnValue({ 'tts.qwen.device': 'cuda-uuid:GPU-1' });
    (gds.getLastKnownGpuDevices as any).mockReturnValue([{ uuid: 'GPU-1', idx: 1 }]);
    const st = resolveKnobForSidecarEnv(getKnob('tts.qwen.device')!);
    expect(st.effective).toBe('cuda-uuid:GPU-1');
    expect(st.staleReason).toBeUndefined();
  });

  it('passes a cuda-uuid override through when no card matches, WITHOUT flagging stale', () => {
    (us.readConfigOverrides as any).mockReturnValue({ 'tts.qwen.device': 'cuda-uuid:GONE' });
    (gds.getLastKnownGpuDevices as any).mockReturnValue([]);
    const st = resolveKnobForSidecarEnv(getKnob('tts.qwen.device')!);
    expect(st.effective).toBe('cuda-uuid:GONE');
    // staleReason is a UI concept; the sidecar decides liveness for itself.
    expect(st.staleReason).toBeUndefined();
  });

  it('is identical to resolveKnob for a non-uuid device value', () => {
    (us.readConfigOverrides as any).mockReturnValue({ 'tts.qwen.device': 'cuda:1' });
    const knob = getKnob('tts.qwen.device')!;
    expect(resolveKnobForSidecarEnv(knob)).toEqual(resolveKnob(knob));
  });

  it('is identical to resolveKnob for a non-device knob', () => {
    (us.readConfigOverrides as any).mockReturnValue({ [KEY]: 0.9 });
    const knob = getKnob(KEY)!;
    expect(resolveKnobForSidecarEnv(knob)).toEqual(resolveKnob(knob));
  });

  it('still honours an env-locked value', () => {
    process.env.QWEN_DEVICE = 'cpu';
    try {
      const st = resolveKnobForSidecarEnv(getKnob('tts.qwen.device')!);
      expect(st.effective).toBe('cpu');
      expect(st.source).toBe('env');
      expect(st.locked).toBe(true);
    } finally {
      delete process.env.QWEN_DEVICE;
    }
  });

  it('still falls through to the registry default when nothing is set', () => {
    const st = resolveKnobForSidecarEnv(getKnob('tts.qwen.device')!);
    expect(st.effective).toBe('auto');
    expect(st.source).toBe('default');
  });
});

describe('envCleanupCandidateKeysFromFileContent — ambient-shadowing fix (#2194 finding 5)', () => {
  it('does not mark as candidate when file value differs from default, even if process.env matches default', () => {
    /* Regression test for the ambient-shadowing bug: the shell exports
       STAGE2_MIN_COVERAGE=0.6 (the default), but the .env FILE has
       STAGE2_MIN_COVERAGE=0.7 (a deliberate pin). process.loadEnvFile()
       does NOT overwrite an already-set process.env key, so process.env
       reads the shell's value (0.6). The old code checked process.env
       and wrongly classified this as a candidate for cleanup. The fixed
       code reads the file and correctly keeps it off the candidate list. */

    const origValue = process.env.STAGE2_MIN_COVERAGE;
    try {
      // Set process.env to the default (simulating shell export)
      process.env.STAGE2_MIN_COVERAGE = '0.6';

      // But the .env file has a non-default value
      const fileContent = 'STAGE2_MIN_COVERAGE=0.7\n';

      const candidates = envCleanupCandidateKeysFromFileContent(fileContent);
      expect(candidates).not.toContain('analyzer.stage2.minCoverage');
    } finally {
      if (origValue !== undefined) {
        process.env.STAGE2_MIN_COVERAGE = origValue;
      } else {
        delete process.env.STAGE2_MIN_COVERAGE;
      }
    }
  });

  it('#6658 - a Gemini structured-output json line is a chosen mode; only an auto line is redundant', () => {
    expect(envCleanupCandidateKeysFromFileContent('ANALYZER_GEMINI_STRUCTURED_OUTPUT=json\n')).toEqual([]);
    expect(envCleanupCandidateKeysFromFileContent('ANALYZER_GEMINI_STRUCTURED_OUTPUT=auto\n')).toEqual(['analyzer.gemini.structuredOutput']);
  });

  it('marks as candidate when file value equals default', () => {
    const fileContent = 'STAGE2_MIN_COVERAGE=0.6\n';
    const candidates = envCleanupCandidateKeysFromFileContent(fileContent);
    expect(candidates).toContain('analyzer.stage2.minCoverage');
  });

  it('still offers the PERSONA_GEN_ENGINE=gemini line old installers wrote (#6222)', () => {
    const candidates = envCleanupCandidateKeysFromFileContent('PERSONA_GEN_ENGINE=gemini\n');
    expect(candidates).toContain('analyzer.personaGeneration.engine');
  });

  it('does not offer PERSONA_GEN_ENGINE=local, which was never a default (#6222)', () => {
    const candidates = envCleanupCandidateKeysFromFileContent('PERSONA_GEN_ENGINE=local\n');
    expect(candidates).not.toContain('analyzer.personaGeneration.engine');
  });

  it('does not mark as candidate when key is missing from file', () => {
    const fileContent = 'SOME_OTHER_KEY=value\n';
    const candidates = envCleanupCandidateKeysFromFileContent(fileContent);
    expect(candidates).not.toContain('analyzer.stage2.minCoverage');
  });

  it('does not mark as candidate when file value is invalid', () => {
    // File has an invalid value for this numeric knob
    const fileContent = 'STAGE2_MIN_COVERAGE=not-a-number\n';
    const candidates = envCleanupCandidateKeysFromFileContent(fileContent);
    expect(candidates).not.toContain('analyzer.stage2.minCoverage');
  });

  it('handles multiple keys in file correctly', () => {
    /* Ensure the function distinguishes between candidates and non-candidates
       when multiple keys are present. */
    const fileContent =
      'STAGE2_MIN_COVERAGE=0.6\n' +   // default — is a candidate
      'STAGE2_MIN_COVERAGE=0.7\n' +   // later occurrence overwrites — not a candidate
      'SEG_ASR_ENABLED=false\n';      // default boolean (default is false) — is a candidate

    const candidates = envCleanupCandidateKeysFromFileContent(fileContent);

    // The later STAGE2_MIN_COVERAGE=0.7 overwrite means it's not default
    expect(candidates).not.toContain('analyzer.stage2.minCoverage');
    // SEG_ASR_ENABLED=false is the default for qa.asr.enabled
    expect(candidates).toContain('qa.asr.enabled');
  });
});

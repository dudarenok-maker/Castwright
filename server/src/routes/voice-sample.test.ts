/* Integration tests for the voice-sample router. Stubs the TTS provider so
   the encoder boundary (real ffmpeg) is the only system dependency. Forces
   the on-disk cache root into a tempdir via VOICE_SAMPLE_AUDIO_DIR so a
   run doesn't leak files into the dev server's audio dir. */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import { NoCapacityError } from '../tts/tts-errors.js';
import { selectTtsProvider } from '../tts/index.js';

/* vi.hoisted so the inner factory below can close over the same vi.fn()
   instance we drive from the tests. selectTtsProvider() returns this stub
   provider; every test orchestrates synthesize() to choose the path. */
const { synthesize } = vi.hoisted(() => ({ synthesize: vi.fn() }));

vi.mock('../tts/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tts/index.js')>();
  return {
    ...actual,
    selectTtsProvider: vi.fn(() => ({ synthesize })),
  };
});

let audioDir: string;
let workspaceDir: string;
let app: Express;
let writeEntry: typeof import('../workspace/voice-library.js').writeEntry;
let purgeCloneArtifacts: typeof import('../workspace/purge-clone-artifacts.js').purgeCloneArtifacts;

beforeAll(async () => {
  audioDir = mkdtempSync(join(tmpdir(), 'audiobook-voice-sample-test-'));
  process.env.VOICE_SAMPLE_AUDIO_DIR = audioDir;
  /* fs-38 Wave 3c, Task 2 — the consent gate reads voice-library entries via
     readEntry(), which resolves WORKSPACE_ROOT (workspace/paths.ts) once at
     module-load time. Redirect it to a throwaway tempdir, same pattern as
     VOICE_SAMPLE_AUDIO_DIR above, so the consent-gate tests below can seed
     real entries without touching (or depending on) the dev workspace. */
  workspaceDir = mkdtempSync(join(tmpdir(), 'audiobook-voice-sample-workspace-'));
  process.env.WORKSPACE_DIR = workspaceDir;

  /* Defer import so the route module reads VOICE_SAMPLE_AUDIO_DIR / WORKSPACE_DIR
     at load time (they're captured in module-level consts). */
  const { voiceSampleRouter } = await import('./voice-sample.js');
  ({ writeEntry } = await import('../workspace/voice-library.js'));
  /* Fix wave (B1) — the real (unmocked) purgeCloneArtifacts, imported so the
     "purge → route" loop test below can prove the ROUTE's own on-disk cache
     file is reachable by purge's real sweep, not a stand-in. */
  ({ purgeCloneArtifacts } = await import('../workspace/purge-clone-artifacts.js'));

  app = express();
  app.use(express.json());
  app.use('/api/voices', voiceSampleRouter);
});

afterAll(() => {
  if (audioDir) rmSync(audioDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (workspaceDir) rmSync(workspaceDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.VOICE_SAMPLE_AUDIO_DIR;
  delete process.env.WORKSPACE_DIR;
});

beforeEach(() => {
  synthesize.mockReset();
  /* Default: 0.5 s of silence at 24 kHz mono int16. ffmpeg encodes this in
     well under a second, so the suite stays fast. */
  const pcm = Buffer.alloc(24_000 * 2 * 0.5, 0);
  synthesize.mockResolvedValue({ pcm, sampleRate: 24_000, mimeType: 'audio/L16' });
  /* Reset disk cache so cache-miss/hit ordering is deterministic. */
  for (const f of readdirSync(audioDir)) rmSync(join(audioDir, f), { force: true });
});

function isMp3Magic(buf: Buffer): boolean {
  if (buf.length < 3) return false;
  /* ID3v2 tag header. */
  if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) return true;
  /* Raw MPEG-2 Layer III frame sync: 11 set bits at the start. */
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return true;
  return false;
}

describe('voice-sample router', () => {
  describe('happy path', () => {
    it('synthesises, encodes to MP3, caches; second call short-circuits', async () => {
      const body = {
        modelKey: 'coqui-xtts-v2',
        voice: { id: 'v_marlow', character: 'Marlow', attributes: ['Male'] },
        text: 'Hello world. This is a voice sample.',
      };

      const res1 = await request(app).post('/api/voices/v_marlow/sample').send(body);

      expect(res1.status).toBe(200);
      expect(res1.body.modelKey).toBe('coqui-xtts-v2');
      expect(res1.body.cached).toBe(false);
      expect(res1.body.url).toMatch(/^\/audio\/voices\/v_marlow-coqui-xtts-v2-[a-z0-9]+\.mp3$/);
      expect(typeof res1.body.durationSec).toBe('number');
      expect(res1.body.durationSec).toBeGreaterThan(0);

      /* File on disk is a real MP3 (not raw PCM with a misleading suffix). */
      const fileName = res1.body.url.split('/').pop() as string;
      const fileBuf = readFileSync(join(audioDir, fileName));
      expect(isMp3Magic(fileBuf)).toBe(true);
      expect(fileBuf.length).toBeGreaterThan(0);
      expect(synthesize).toHaveBeenCalledTimes(1);

      /* Second identical request — disk cache hit, no re-synth. */
      const res2 = await request(app).post('/api/voices/v_marlow/sample').send(body);

      expect(res2.status).toBe(200);
      expect(res2.body.cached).toBe(true);
      expect(res2.body.url).toBe(res1.body.url);
      expect(synthesize).toHaveBeenCalledTimes(1);
    });

    it('different text under the same voice produces a distinct cache entry', async () => {
      const base = {
        modelKey: 'coqui-xtts-v2',
        voice: { id: 'v_oduvan', character: 'Oduvan', attributes: ['Male'] },
      };
      const a = await request(app)
        .post('/api/voices/v_oduvan/sample')
        .send({ ...base, text: 'First line.' });
      const b = await request(app)
        .post('/api/voices/v_oduvan/sample')
        .send({ ...base, text: 'Second different line.' });

      expect(a.status).toBe(200);
      expect(b.status).toBe(200);
      expect(a.body.url).not.toBe(b.body.url);
      expect(a.body.url).toMatch(/\.mp3$/);
      expect(b.body.url).toMatch(/\.mp3$/);
      expect(synthesize).toHaveBeenCalledTimes(2);
    });
  });

  describe('validation', () => {
    it('400 invalid_model when modelKey is unknown', async () => {
      const res = await request(app)
        .post('/api/voices/v_marlow/sample')
        .send({ modelKey: 'nope', text: 'x' });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_model');
      expect(synthesize).not.toHaveBeenCalled();
    });

    it('400 invalid_model when modelKey is missing', async () => {
      const res = await request(app).post('/api/voices/v_marlow/sample').send({ text: 'x' });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_model');
      expect(synthesize).not.toHaveBeenCalled();
    });
  });

  describe('error mapping', () => {
    it('maps a sidecar "voice not designed" 409 to a clean 409 voice_not_designed (#1063)', async () => {
      // The sidecar now returns 409 `voice_not_designed` for a missing .pt;
      // sidecar.ts surfaces it as "Local voice engine returned 409: {json}".
      // The route must re-map that to a distinct 4xx + actionable copy, NOT the
      // generic 502 tts_failed.
      synthesize.mockRejectedValueOnce(
        new Error(
          'Local voice engine returned 409: {"detail":"Qwen voice \'qwen-x\' has not been designed yet. Design it first via POST /qwen/design-voice.","code":"voice_not_designed"}',
        ),
      );
      const res = await request(app)
        .post('/api/voices/v_x/sample')
        .send({ modelKey: 'qwen3-tts-0.6b', voice: { id: 'v_x', character: 'X' }, text: 'Hi.' });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('voice_not_designed');
      expect(res.body.message).toMatch(/design it first/i);
      // The friendly copy must not echo the raw sidecar JSON / path.
      expect(res.body.message).not.toMatch(/\.pt|POST \/qwen/);
    });

    /* GATE 1 — the sidecar gained a DISTINCT `voice_language_unsupported` 409
       (a subclass of VoiceNotDesignedError with its own code, main.py's
       /synthesize handler). Its detail contains neither `voice_not_designed`
       nor "not been designed yet", so it missed the arm above and fell
       through to the generic 502 `tts_failed` — the caller was told the
       gateway broke instead of the one thing it can act on. The rejection
       string below is the real sidecar body verbatim, wrapped exactly as
       sidecar.ts's `throwForResponse` wraps it. */
    it('maps a sidecar voice_language_unsupported 409 to a clean 409, not 502 tts_failed', async () => {
      synthesize.mockRejectedValueOnce(
        Object.assign(
          new Error(
            'Local voice engine returned 409: {"detail":"Voice \'xtts-abc\' cannot render in language \'cs\' — not supported by the loaded XTTS model (supported: [\'en\', \'es\', \'de\']).","code":"voice_language_unsupported"}',
          ),
          { transient: false, status: 409, poisoned: false },
        ),
      );
      const res = await request(app)
        .post('/api/voices/v_lang/sample')
        .send({ modelKey: 'coqui-xtts-v2', voice: { id: 'v_lang', character: 'L' }, text: 'Hi.' });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('voice_language_unsupported');
      // The remedy `voice_not_designed` implies (design/clone it again) is the
      // WRONG one here and must not be what the user is told.
      expect(res.body.message).not.toMatch(/design it first/i);
      // Friendly copy, never the raw sidecar JSON.
      expect(res.body.message).not.toMatch(/\{"detail"/);
    });

    it('still maps an unrecognised synth failure to 502 tts_failed', async () => {
      synthesize.mockRejectedValueOnce(new Error('some unexpected boom'));
      const res = await request(app)
        .post('/api/voices/v_y/sample')
        .send({ modelKey: 'coqui-xtts-v2', voice: { id: 'v_y', character: 'Y' }, text: 'Hi.' });
      expect(res.status).toBe(502);
      expect(res.body.code).toBe('tts_failed');
    });

    /* #4236 -- the cache write (`writeFile(filePath, mp3)`) failing, or any fs fault under the route, reaches the
       same catch; a node fs error's message embeds the absolute cache path. */
    it('answers a path-free 502 tts_failed message when an fs error reaches the catch', async () => {
      /* The real Node shape of a write-syscall failure (an fd write): code + syscall, NO `path`, and no
         path in the message -- so it skips the early `isFsPathError` arm and only the final
         `requestFailureMessageFs` curates it. */
      synthesize.mockRejectedValueOnce(
        Object.assign(new Error('ENOSPC: no space left on device, write'), {
          code: 'ENOSPC',
          syscall: 'write',
        }),
      );
      const res = await request(app)
        .post('/api/voices/v_y/sample')
        .send({ modelKey: 'coqui-xtts-v2', voice: { id: 'v_y', character: 'Y' }, text: 'Hi.' });
      expect(res.status).toBe(502);
      expect(res.body.code).toBe('tts_failed');
      expect(res.body.message).not.toContain(audioDir);
      expect(res.body.message).toBe(
        'Files could not be read or written. Check free disk space and folder permissions.',
      );
    });

    /* An fs error's message embeds the path; a folder titled "The Quota" must not read as a rate limit. */
    it('answers 502 tts_failed, not 429 rate_limited, for an fs error on a path containing "quota"', async () => {
      const abs = join(audioDir, 'The Quota', 'voice-sample-abc.mp3');
      synthesize.mockRejectedValueOnce(
        Object.assign(new Error(`EBUSY: resource busy or locked, open '${abs}'`), {
          code: 'EBUSY',
          syscall: 'open',
          path: abs,
        }),
      );
      const res = await request(app)
        .post('/api/voices/v_y/sample')
        .send({ modelKey: 'coqui-xtts-v2', voice: { id: 'v_y', character: 'Y' }, text: 'Hi.' });
      expect(res.status).toBe(502);
      expect(res.body.code).toBe('tts_failed');
      expect(res.body.message).not.toContain('Quota');
    });
  });

  describe('evidence-driven sample text (no text in body)', () => {
    /* The route's buildSampleText is internal, but we can verify its
       behaviour through synthesize's call arguments — the route hands
       the selected text straight to the provider. */
    it('picks the longest evidence quote when ≥1 quote is long enough', async () => {
      const short = 'Cold supper it is, then.'; // 24 chars
      const medium =
        '“Hard to starboard,” he said, not loudly, because Halloran had never had to be loud to be obeyed.'; // ~95 chars
      const long =
        '“Mr. Vance, you will reef the topsails before the next bell. You will do it without comment, and you will report back to me when it is done — and not, sir, a moment before.”'; // ~180 chars

      const res = await request(app)
        .post('/api/voices/v_halloran/sample')
        .send({
          modelKey: 'coqui-xtts-v2',
          voice: { id: 'v_halloran', character: 'Halloran', attributes: ['Male'] },
          /* Intentionally unsorted to exercise the defensive resort.
             CharacterHint.evidence is string[] on the wire (see
             server/src/tts/voice-mapping.ts), not {quote}[]. */
          characterHint: { evidence: [short, long, medium] },
        });

      expect(res.status).toBe(200);
      expect(synthesize).toHaveBeenCalledTimes(1);
      const args = synthesize.mock.calls[0][0] as { text: string };
      /* The longest quote (with surrounding quote marks stripped) is what
         gets synthesized. We strip the same way buildSampleText does. */
      const expected = long.replace(/^[“”"'‘’\s]+|[“”"'‘’\s]+$/g, '').trim();
      expect(args.text).toBe(expected);
    });

    it('uses short real quotes verbatim — never pads with "<character> said:" or any other fabrication', async () => {
      const shortReal = '“Cold supper it is, then, and may the wind take the rest.”'; // ~50 chars
      const res = await request(app)
        .post('/api/voices/v_marcus/sample')
        .send({
          modelKey: 'coqui-xtts-v2',
          voice: { id: 'v_marcus', character: 'Marcus', attributes: ['Male'] },
          characterHint: {
            evidence: [shortReal, '“Aye.”'],
          },
        });

      expect(res.status).toBe(200);
      const args = synthesize.mock.calls[0][0] as { text: string };
      /* The longest real quote is returned as-is (smart-quote-stripped),
         no "Marcus said: " prefix, no padding text. The user accepts a
         shorter sample over an invented longer one. */
      const expected = shortReal.replace(/^[“”"'‘’\s]+|[“”"'‘’\s]+$/g, '').trim();
      expect(args.text).toBe(expected);
      expect(args.text.startsWith('Marcus said:')).toBe(false);
      expect(args.text).not.toContain("I'm Marcus");
    });

    it('uses the longest available evidence even when every quote is well under 80 chars', async () => {
      const res = await request(app)
        .post('/api/voices/v_terse/sample')
        .send({
          modelKey: 'coqui-xtts-v2',
          voice: { id: 'v_terse', character: 'Terse', attributes: ['Male'] },
          /* All quotes short — there's no quote that meets the old
             MIN_CHARS threshold. Used to fall through to the canned
             "Hello. I'm…" script; now must use the longest real one. */
          characterHint: {
            evidence: ['Aye.', 'Yes.', 'No, sir.'],
          },
        });

      expect(res.status).toBe(200);
      const args = synthesize.mock.calls[0][0] as { text: string };
      expect(args.text).toBe('No, sir.');
      expect(args.text).not.toContain("I'm Terse");
    });

    it('falls back to the generic "Hello. I\'m …" script ONLY when the evidence array is genuinely empty', async () => {
      const res = await request(app)
        .post('/api/voices/v_new/sample')
        .send({
          modelKey: 'coqui-xtts-v2',
          voice: { id: 'v_new', character: 'Newcomer', attributes: ['Female', 'Alto'] },
          characterHint: { evidence: [] },
        });

      expect(res.status).toBe(200);
      const args = synthesize.mock.calls[0][0] as { text: string };
      expect(args.text.startsWith("Hello. I'm Newcomer.")).toBe(true);
    });

    it('treats whitespace-only / quote-mark-only evidence entries as empty for fallback purposes', async () => {
      /* The verifier will normally drop these upstream, but defensively
         the route must also collapse them to "no evidence" before the
         canned-script fallback fires (rather than synthesising a
         zero-length string). */
      const res = await request(app)
        .post('/api/voices/v_blank/sample')
        .send({
          modelKey: 'coqui-xtts-v2',
          voice: { id: 'v_blank', character: 'Blank', attributes: ['Male'] },
          characterHint: { evidence: ['  ', '“”', '\n'] },
        });

      expect(res.status).toBe(200);
      const args = synthesize.mock.calls[0][0] as { text: string };
      expect(args.text.startsWith("Hello. I'm Blank.")).toBe(true);
    });
  });

  describe('raw-speaker bypass (Base voices tab)', () => {
    /* When the client sets rawEngine + rawSpeaker, the picker is bypassed
       and the named speaker is synthesised directly. This is what the
       "Base voices" tab and family-header Play buttons rely on so an
       unmodified preview of a specific speaker is reproducible. */

    it('passes rawSpeaker directly to the provider, skipping pickVoiceForEngine', async () => {
      const res = await request(app)
        .post('/api/voices/v_anything/sample')
        .send({
          modelKey: 'coqui-xtts-v2',
          /* Voice profile attributes that would normally land on a male-deep
             pick — we want to confirm the override wins regardless. */
          voice: {
            id: 'v_anything',
            character: 'Brann',
            attributes: ['Male', 'Deep', 'Authoritative'],
          },
          characterHint: { gender: 'male' },
          rawEngine: 'coqui',
          rawSpeaker: 'Asya Anara',
        });

      expect(res.status).toBe(200);
      expect(synthesize).toHaveBeenCalledTimes(1);
      const args = synthesize.mock.calls[0][0] as { voiceName: string; text: string };
      expect(args.voiceName).toBe('Asya Anara');
      /* Default raw sample text — engine-agnostic neutral sentence. */
      expect(args.text).toMatch(/unmodified model voice/i);
    });

    it('caches raw samples by (engine, speaker), independent of the voiceId path', async () => {
      /* Same raw speaker on two different voiceId paths should resolve to
         the same on-disk file so unused base voices don't get re-synthesised
         once per voiceId they happen to ride along. */
      const a = await request(app).post('/api/voices/v_one/sample').send({
        modelKey: 'coqui-xtts-v2',
        rawEngine: 'coqui',
        rawSpeaker: 'Asya Anara',
      });
      const b = await request(app).post('/api/voices/v_two/sample').send({
        modelKey: 'coqui-xtts-v2',
        rawEngine: 'coqui',
        rawSpeaker: 'Asya Anara',
      });

      expect(a.status).toBe(200);
      expect(b.status).toBe(200);
      expect(a.body.url).toBe(b.body.url);
      expect(synthesize).toHaveBeenCalledTimes(1);
      /* Cache scope must NOT include the voiceId path component. */
      expect(a.body.url).not.toContain('v_one');
      expect(a.body.url).not.toContain('v_two');
      expect(a.body.url).toMatch(/raw-coqui-/);
    });

    it('uses a Gemini-compatible modelKey when the project is on Coqui but the raw voice is Gemini', async () => {
      /* A user clicking Play on Gemini · Charon while the project's
         modelKey is coqui-xtts-v2 must still route to a Gemini provider —
         otherwise the synth would send "Charon" to the Coqui sidecar and
         500 mid-synth. */
      const res = await request(app).post('/api/voices/v_x/sample').send({
        modelKey: 'coqui-xtts-v2',
        rawEngine: 'gemini',
        rawSpeaker: 'Charon',
      });
      expect(res.status).toBe(200);
      /* Cache filename should reflect the effective modelKey (gemini-2.5-flash)
         so a later Coqui-routed request for the same character doesn't
         collide with this entry. */
      expect(res.body.url).toMatch(/gemini-2\.5-flash/);
    });

    it('re-picks a matching model key when a raw sample names a different engine', async () => {
      const res = await request(app)
        .post('/api/voices/any-voice/sample')
        .send({ modelKey: 'coqui-xtts-v2', rawEngine: 'kokoro', rawSpeaker: 'af_heart' });

      expect(res.status).toBe(200);
      expect(res.body.modelKey).toBe('coqui-xtts-v2'); // response echoes the REQUEST key
      /* The EFFECTIVE key routed to the provider is the re-picked one —
         the stronger check, since the response body always echoes back
         whatever modelKey the request sent. */
      const args = synthesize.mock.calls[0][0] as { modelKey: string };
      expect(args.modelKey).toBe('kokoro-v1');
    });

    it('leaves the request key alone when it already routes to the requested engine', async () => {
      const res = await request(app)
        .post('/api/voices/any-voice/sample')
        .send({ modelKey: 'gemini-3.1-flash', rawEngine: 'gemini', rawSpeaker: 'Charon' });

      expect(res.status).toBe(200);
      const args = synthesize.mock.calls[0][0] as { modelKey: string };
      expect(args.modelKey).toBe('gemini-3.1-flash');
    });
  });

  describe('srv-43 voiceUuid resolution', () => {
    /* A Qwen /sample whose voice carries voiceUuid should resolve the
       storage key as `qwen-<uuid>`, not `qwen-<name>`. The profile drawer
       must include voiceUuid on the voice it POSTs so the player hits the
       cache the design route wrote under that uuid key. */
    it('resolves qwen-<uuid> when voice carries voiceUuid (not qwen-<name>)', async () => {
      const res = await request(app)
        .post('/api/voices/v_wren/sample')
        .send({
          modelKey: 'qwen3-tts-0.6b',
          voice: {
            id: 'v_wren',
            character: 'Wren',
            attributes: [],
            voiceUuid: 'U1',
            overrideTtsVoices: { qwen: { name: 'qwen-wren' } },
          },
          text: 'Hello from Wren.',
        });

      expect(res.status).toBe(200);
      expect(synthesize).toHaveBeenCalledTimes(1);
      const args = synthesize.mock.calls[0][0] as { voiceName: string };
      /* With voiceUuid present the storage key MUST be qwen-U1, not qwen-wren. */
      expect(args.voiceName).toBe('qwen-U1');
    });
  });

  describe('fs-59 W4b — language threading', () => {
    it('forwards a supplied language to provider.synthesize', async () => {
      const res = await request(app)
        .post('/api/voices/v_zh/sample')
        .send({
          modelKey: 'coqui-xtts-v2',
          voice: { id: 'v_zh', character: 'Zhou', attributes: ['Male'] },
          text: 'Hello.',
          language: 'zh',
        });

      expect(res.status).toBe(200);
      expect(synthesize).toHaveBeenCalledTimes(1);
      const args = synthesize.mock.calls[0][0] as { language?: string };
      expect(args.language).toBe('zh');
    });

    it('omits language when not supplied (backward-compatible)', async () => {
      const res = await request(app)
        .post('/api/voices/v_en/sample')
        .send({
          modelKey: 'coqui-xtts-v2',
          voice: { id: 'v_en', character: 'Ellen', attributes: ['Female'] },
          text: 'Hello.',
        });

      expect(res.status).toBe(200);
      expect(synthesize).toHaveBeenCalledTimes(1);
      const args = synthesize.mock.calls[0][0] as { language?: string };
      expect(args.language).toBeUndefined();
    });

    it('forwards language on the raw-speaker bypass path too', async () => {
      const res = await request(app).post('/api/voices/v_raw/sample').send({
        modelKey: 'coqui-xtts-v2',
        rawEngine: 'coqui',
        rawSpeaker: 'Asya Anara',
        language: 'ja',
      });

      expect(res.status).toBe(200);
      const args = synthesize.mock.calls[0][0] as { language?: string };
      expect(args.language).toBe('ja');
    });
  });

  /* #1951 review fix (M4, seam 1). The route now tells the provider whether
     the voice it resolved is CLONED, so a supplied `language` can actually
     reach Qwen's cloned-voice mapping (`resolveWireLanguage`). Without the
     flag the audition renders from the clone's permanently-"English" manifest
     while the chapter renders in the book's language.

     Cloned-ness is read off the LIBRARY ENTRY (`entry.provenance`), not the
     client-supplied `voice.overrideTtsVoices[…].provenance`, for the same
     reason the consent gate directly above does: the client is not trusted
     with this fact, and the route already holds the authoritative entry by
     this point. */
  describe('#1951 — cloned flag threaded to the provider', () => {
    const consent = {
      personName: 'Gran',
      relationship: 'family-with-permission' as const,
      permittedUse: 'personal' as const,
      attestedAt: '2026-01-01T00:00:00.000Z',
      attestedBy: 'me',
    };

    async function seedCloned(voiceUuid: string, provenance: 'cloned' | 'designed') {
      await writeEntry({
        voiceUuid,
        name: 'Gran',
        provenance,
        tags: [],
        pinned: false,
        engines: {},
        ...(provenance === 'cloned' ? { consent: { ...consent } } : {}),
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
    }

    function sampleBody(voiceUuid: string, language?: string) {
      return {
        modelKey: 'qwen3-tts-0.6b',
        voice: {
          id: 'v_gran',
          character: 'Gran',
          overrideTtsVoices: {
            qwen: { name: `qwen-${voiceUuid}`, libraryUuid: voiceUuid, provenance: 'cloned' as const },
          },
        },
        text: 'Guten Abend.',
        ...(language ? { language } : {}),
      };
    }

    it('sends cloned:true for a cloned library voice', async () => {
      const voiceUuid = 'cloned-lang-1';
      await seedCloned(voiceUuid, 'cloned');

      const res = await request(app).post('/api/voices/v_gran/sample').send(sampleBody(voiceUuid, 'de'));

      expect(res.status).toBe(200);
      const args = synthesize.mock.calls[0][0] as { cloned?: boolean; language?: string };
      expect(args.cloned).toBe(true);
      expect(args.language).toBe('de');
    });

    /* A DESIGNED voice resolves to the identical `qwen-<uuid>` key shape, so
       key shape can never be the test — provenance is. It must stay unflagged:
       its manifest language already matches the book, and flagging it would
       change behaviour for every designed voice. */
    it('does not flag a designed library voice sharing the same key shape', async () => {
      const voiceUuid = 'designed-lang-1';
      await seedCloned(voiceUuid, 'designed');

      const res = await request(app).post('/api/voices/v_gran/sample').send(sampleBody(voiceUuid, 'de'));

      expect(res.status).toBe(200);
      const args = synthesize.mock.calls[0][0] as { cloned?: boolean };
      expect(args.cloned).toBeFalsy();
    });
  });

  describe('provider errors', () => {
    it('503 sidecar_down when the sidecar is unreachable', async () => {
      synthesize.mockRejectedValueOnce(new Error('sidecar not reachable at http://localhost:9000'));
      const res = await request(app)
        .post('/api/voices/v_marlow/sample')
        .send({ modelKey: 'coqui-xtts-v2', text: 'x' });
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('sidecar_down');
    });

    it('429 rate_limited when the upstream rate-limits', async () => {
      synthesize.mockRejectedValueOnce(new Error('Gemini returned 429: rate limit exceeded'));
      const res = await request(app)
        .post('/api/voices/v_marlow/sample')
        .send({ modelKey: 'coqui-xtts-v2', text: 'x' });
      expect(res.status).toBe(429);
      expect(res.body.code).toBe('rate_limited');
    });

    /* #6423 — the error's message carries the voice id, and `qwen-socrates`
       matches the /rate/ scan. */
    it('409 voice_load_failed, not 429, for a voice id containing "rate"', async () => {
      const { VoiceLoadFailedError } = await import('../tts/tts-errors.js');
      synthesize.mockRejectedValueOnce(new VoiceLoadFailedError('qwen-socrates'));
      const res = await request(app)
        .post('/api/voices/v_marlow/sample')
        .send({ modelKey: 'coqui-xtts-v2', text: 'x' });
      expect(res.status).toBe(409);
      expect(res.body).toEqual({
        code: 'voice_load_failed',
        message: "Voice 'qwen-socrates' could not be loaded.",
      });
    });

    it('502 tts_failed on a generic synthesis failure', async () => {
      synthesize.mockRejectedValueOnce(new Error('Something else went wrong.'));
      const res = await request(app)
        .post('/api/voices/v_marlow/sample')
        .send({ modelKey: 'coqui-xtts-v2', text: 'x' });
      expect(res.status).toBe(502);
      expect(res.body.code).toBe('tts_failed');
    });

    /* #3702 -- selectTtsProvider's only failure is this plain Error (no `code`/`syscall`), so
       the fs seam wrapped around it never curates it (inert by construction): the message
       reaches the client unchanged. */
    it('500 provider_unavailable passes the real selectTtsProvider error through unchanged (#3702)', async () => {
      const message = 'Gemini TTS selected but no API key is configured.';
      vi.mocked(selectTtsProvider).mockImplementationOnce(() => {
        throw new Error(message);
      });
      const res = await request(app)
        .post('/api/voices/v_marlow/sample')
        .send({ modelKey: 'coqui-xtts-v2', text: 'x' });
      expect(res.status).toBe(500);
      expect(res.body.code).toBe('provider_unavailable');
      expect(res.body.message).toBe(message);
    });

    it('503 no_capacity with the named blockers when admission gives up (#1839)', async () => {
      synthesize.mockRejectedValueOnce(
        new NoCapacityError('qwen', 4100, 'cuda:0', [
          { model: 'Coqui XTTS', remedy: 'Use its Stop button, at the top of the window.' },
        ]),
      );
      const res = await request(app)
        .post('/api/voices/v_marlow/sample')
        .send({ modelKey: 'coqui-xtts-v2', text: 'x' });
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('no_capacity');
      expect(res.body.blockers).toEqual([
        { model: 'Coqui XTTS', remedy: 'Use its Stop button, at the top of the window.' },
      ]);
      expect(res.body.message).toContain('Coqui XTTS');
    });
  });

  describe('cloned-voice consent gate (fs-38 Wave 3c, Task 2)', () => {
    /* The bug this closes: the cast-view sample route cached under
       `cacheScope = voiceId` (the CHARACTER's id, not the voice's storage
       key) and served a cache hit via a bare `existsSync` short-circuit with
       no consent check anywhere in the route. After a revoke, every other
       artifact was erased, but this route kept serving the cached MP3 —
       permanently, since nothing ever busts that cache entry. The gate must
       run BEFORE the existsSync check so a pre-existing cache hit can't
       bypass it. */
    const baseConsent = {
      personName: 'Gran',
      relationship: 'family-with-permission' as const,
      permittedUse: 'personal' as const,
      attestedAt: '2026-01-01T00:00:00.000Z',
      attestedBy: 'me',
    };

    it('(a) refuses a revoked cloned character even when a cached file already exists', async () => {
      const voiceUuid = 'revoked-cast-1';
      await writeEntry({
        voiceUuid,
        name: 'Gran',
        provenance: 'cloned',
        tags: [],
        pinned: false,
        engines: {},
        consent: { ...baseConsent },
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });

      const body = {
        modelKey: 'qwen3-tts-0.6b',
        voice: {
          id: 'v_gran',
          character: 'Gran',
          overrideTtsVoices: {
            qwen: { name: `qwen-${voiceUuid}`, libraryUuid: voiceUuid, provenance: 'cloned' as const },
          },
        },
        text: 'Hello, dear.',
      };

      /* Consent is currently valid — the audition plays and gets cached, same
         as any other character. */
      const before = await request(app).post('/api/voices/v_gran/sample').send(body);
      expect(before.status).toBe(200);
      expect(before.body.cached).toBe(false);
      expect(synthesize).toHaveBeenCalledTimes(1);

      /* Revoke. The cached MP3 from the call above is still sitting on disk —
         this is the exact scenario the bug allowed through. */
      await writeEntry({
        voiceUuid,
        name: 'Gran',
        provenance: 'cloned',
        tags: [],
        pinned: false,
        engines: {},
        consent: { ...baseConsent, revokedAt: '2026-07-20T00:00:00.000Z' },
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });

      const after = await request(app).post('/api/voices/v_gran/sample').send(body);
      expect(after.status).toBe(403);
      expect(after.body.error).toMatch(/consent/i);
      /* Not re-synthesised (still refused) AND not served from the stale
         cache either — the gate precedes the existsSync short-circuit. */
      expect(synthesize).toHaveBeenCalledTimes(1);
    });

    it('fix wave (finding 1): a cloned character caches under the resolved storage-key scope, not the character id — a designed character is unaffected', async () => {
      /* This is what makes the purge sweep (purge-clone-artifacts.ts, which
         already sweeps `qwen-<uuid>`/`xtts-<uuid>`) able to reach the
         cast-view route's cache at all: before this fix, a cloned
         character's audition here was cached under `voiceId`
         (`v_cloned-scope-1`), a scope no purge call could ever derive from
         `voiceUuid` alone. */
      const clonedUuid = 'cloned-scope-1';
      await writeEntry({
        voiceUuid: clonedUuid,
        name: 'Scoped Clone',
        provenance: 'cloned',
        tags: [],
        pinned: false,
        engines: {},
        consent: { ...baseConsent },
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
      const clonedRes = await request(app)
        .post('/api/voices/v_cloned_scope/sample')
        .send({
          modelKey: 'qwen3-tts-0.6b',
          voice: {
            id: 'v_cloned_scope',
            character: 'Scoped Clone',
            overrideTtsVoices: {
              qwen: { name: `qwen-${clonedUuid}`, libraryUuid: clonedUuid, provenance: 'cloned' as const },
            },
          },
          text: 'Cache scope check.',
        });
      expect(clonedRes.status).toBe(200);
      // Scoped by the resolved storage key (qwen-<uuid>), NOT the character id.
      expect(clonedRes.body.url).toMatch(new RegExp(`^/audio/voices/qwen-${clonedUuid}-`));
      expect(clonedRes.body.url).not.toContain('v_cloned_scope');

      const designedUuid = 'designed-scope-1';
      await writeEntry({
        voiceUuid: designedUuid,
        name: 'Scoped Designed',
        provenance: 'designed',
        tags: [],
        pinned: false,
        engines: {},
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
      const designedRes = await request(app)
        .post('/api/voices/v_designed_scope/sample')
        .send({
          modelKey: 'qwen3-tts-0.6b',
          voice: {
            id: 'v_designed_scope',
            character: 'Scoped Designed',
            overrideTtsVoices: {
              qwen: { name: `qwen-${designedUuid}`, libraryUuid: designedUuid, provenance: 'designed' as const },
            },
          },
          text: 'Cache scope check.',
        });
      expect(designedRes.status).toBe(200);
      // Unchanged: still scoped by the character id (voiceId), byte-for-byte.
      expect(designedRes.body.url).toMatch(/^\/audio\/voices\/v_designed_scope-/);
    });

    it('(c) the raw-speaker bypass refuses a cloned storage key with revoked consent', async () => {
      const voiceUuid = 'revoked-raw-1';
      await writeEntry({
        voiceUuid,
        name: 'Uncle',
        provenance: 'cloned',
        tags: [],
        pinned: false,
        engines: {},
        consent: { ...baseConsent, revokedAt: '2026-07-20T00:00:00.000Z' },
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });

      const res = await request(app).post('/api/voices/v_anyone/sample').send({
        modelKey: 'coqui-xtts-v2',
        rawEngine: 'coqui',
        rawSpeaker: `xtts-${voiceUuid}`,
      });

      expect(res.status).toBe(403);
      expect(res.body.error).toMatch(/consent/i);
      expect(synthesize).not.toHaveBeenCalled();
    });

    /* GATE 1 fix (C4) — the sibling of (c) that was missing, and the reason
       this guard survived the branch's other case-fold fixes: (c) only ever
       sent the canonical lower-case key. `voice-override-linked.test.ts`'s
       "MAJOR-1 fix-round: rejects a case-varied planted key" and
       `preserve-cast-voices.test.ts`'s "[#1899] throws case-insensitively"
       are the two siblings that DID have one.

       The bypass is real, not theoretical: the sidecar sanitises with
       `re.sub(r"[^A-Za-z0-9_.-]", "_", voice_id)` (case-preserving) and then
       `os.path.isfile`, so on NTFS/APFS `XTTS-<uuid>.pt` opens the real
       `xtts-<uuid>.pt`. Asserting the 403 alone would be the placebo shape
       the review warned about, so this also asserts `synthesize` was never
       reached — no audio of the revoked person's voice was produced at all —
       and that nothing was cached under the case-varied `raw-coqui-<djb2>`
       scope, which no purge sweep computes (it only ever hashes the
       lower-case key). */
    it('GATE 1 C4: (c) with a CASE-VARIED raw key — `XTTS-<uuid>` must not slip past the consent gate', async () => {
      const voiceUuid = 'revoked-raw-case-1';
      await writeEntry({
        voiceUuid,
        name: 'Uncle',
        provenance: 'cloned',
        tags: [],
        pinned: false,
        engines: {},
        consent: { ...baseConsent, revokedAt: '2026-07-20T00:00:00.000Z' },
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });

      const res = await request(app).post('/api/voices/v_anyone/sample').send({
        modelKey: 'coqui-xtts-v2',
        rawEngine: 'coqui',
        rawSpeaker: `XTTS-${voiceUuid}`, // the only difference from (c)
      });

      expect(res.status).toBe(403);
      expect(res.body.error).toMatch(/consent/i);
      // The actual bypass consequence: no audio was ever synthesised...
      expect(synthesize).not.toHaveBeenCalled();
      // ...and no MP3 was left in a cache scope no purge can reach.
      expect(res.body.url).toBeUndefined();
    });

    /* GATE 2 fix (C-B2) — the uuid TAIL, the half the C4 prefix fold left
       open. `xtts-ABC` against a real uuid of `abc` renders while consent is
       valid (NTFS/APFS resolve it), but the audition lands in a
       `raw-coqui-<djb2('xtts-ABC')>` scope `purgeCloneArtifacts` cannot
       compute and the sidecar's latents stay resident under the raw key that
       canonical-key `/xtts/evict-voice` misses — so a later revoke answers
       200 with `failed: []`, claiming an erasure it did not achieve.

       The fixture makes the divergence explicit rather than relying on the
       host filesystem: the entry DIRECTORY is `<uuid>` in one spelling while
       its manifest's own `voiceUuid` is another. That is exactly the state
       `readEntry` observes on NTFS/APFS when a client sends a case-varied
       tail — it resolves the real entry, whose canonical uuid is spelled
       differently from the key it was asked for — and it reproduces on a
       case-SENSITIVE CI runner too, where the case-varied request would
       simply 404 and prove nothing.

       Asserting the status alone would be the placebo shape: what actually
       matters is that no audio was produced and nothing was left in a cache
       scope no purge can reach, so both are asserted. */
    it('GATE 2 C-B2: a non-canonical uuid TAIL is refused, not rendered under a key revoke cannot erase', async () => {
      const canonicalUuid = 'tail-case-1';
      const requestedKey = 'Tail-Case-1'; // what a case-varied client sends
      const dir = join(workspaceDir, 'voice-library', requestedKey);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'voice.json'),
        JSON.stringify({
          voiceUuid: canonicalUuid,
          name: 'Gran',
          provenance: 'cloned',
          tags: [],
          pinned: false,
          engines: {},
          consent: { ...baseConsent }, // consent is VALID — this is not a consent bypass
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        }),
      );

      const res = await request(app).post('/api/voices/v_anyone/sample').send({
        modelKey: 'coqui-xtts-v2',
        rawEngine: 'coqui',
        rawSpeaker: `xtts-${requestedKey}`,
      });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('noncanonical_clone_key');
      // No audio of this person's voice was produced at all...
      expect(synthesize).not.toHaveBeenCalled();
      // ...and nothing landed in a cache scope no purge sweep can compute.
      expect(res.body.url).toBeUndefined();
      expect(readdirSync(audioDir)).toHaveLength(0);
    });

    it('GATE 2 C-B2: the canonical key for the same entry still renders', async () => {
      /* The discriminating pair for the test above — proves the refusal keys
         off "not this voice's own key", not off the entry being unusable. */
      const canonicalUuid = 'tail-case-2';
      await writeEntry({
        voiceUuid: canonicalUuid,
        name: 'Gran',
        provenance: 'cloned',
        tags: [],
        pinned: false,
        engines: {},
        consent: { ...baseConsent },
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });

      const res = await request(app).post('/api/voices/v_anyone/sample').send({
        modelKey: 'coqui-xtts-v2',
        rawEngine: 'coqui',
        rawSpeaker: `xtts-${canonicalUuid}`,
      });

      expect(res.status).toBe(200);
      expect(synthesize).toHaveBeenCalledTimes(1);
    });

    it('(raw analogue of d) a non-cloned (designed) library voice is unaffected via the raw-speaker bypass', async () => {
      /* Fix wave (finding 4) — (a)/(c)/(d) above cover the raw branch's
         REVOKED case (c) and the normal branch's designed case (d), but
         there was no raw-branch analogue of (d): a designed voice's storage
         key handed straight to rawSpeaker should sail through the gate
         exactly like the normal branch does. Same code path (the gate reads
         `engine`/`voiceName` generically, not branch-specific), so risk is
         low, but nothing pinned it. */
      const voiceUuid = 'designed-raw-1';
      await writeEntry({
        voiceUuid,
        name: 'Designed Raw',
        provenance: 'designed',
        tags: [],
        pinned: false,
        engines: {},
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });

      const res = await request(app).post('/api/voices/v_anyone/sample').send({
        modelKey: 'coqui-xtts-v2',
        rawEngine: 'coqui',
        rawSpeaker: `xtts-${voiceUuid}`,
      });

      expect(res.status).toBe(200);
      expect(synthesize).toHaveBeenCalledTimes(1);
    });

    it('(d) a non-cloned (designed) library voice is unaffected — cache behaviour unchanged', async () => {
      const voiceUuid = 'designed-1';
      await writeEntry({
        voiceUuid,
        name: 'Designed Bard',
        provenance: 'designed',
        tags: [],
        pinned: false,
        engines: {},
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });

      const body = {
        modelKey: 'qwen3-tts-0.6b',
        voice: {
          id: 'v_bard',
          character: 'Bard',
          overrideTtsVoices: {
            qwen: { name: `qwen-${voiceUuid}`, libraryUuid: voiceUuid, provenance: 'designed' as const },
          },
        },
        text: 'A designed voice, unaffected by the clone consent gate.',
      };

      const res1 = await request(app).post('/api/voices/v_bard/sample').send(body);
      expect(res1.status).toBe(200);
      expect(res1.body.cached).toBe(false);
      expect(synthesize).toHaveBeenCalledTimes(1);

      /* Second identical request — still a normal cache hit, unaffected. */
      const res2 = await request(app).post('/api/voices/v_bard/sample').send(body);
      expect(res2.status).toBe(200);
      expect(res2.body.cached).toBe(true);
      expect(synthesize).toHaveBeenCalledTimes(1);
    });
  });

  /* Fix wave (B1) — closes the loop the two disjoint halves left open:
     voice-sample.test.ts's "fix wave (finding 1)" test above proves the
     ROUTE computes the right cache-scope URL; purge-clone-artifacts.test.ts
     proves purgeCloneArtifacts's OWN sweep deletes a file it's HANDED a
     scope for. Neither drives the real route AND then purges the file it
     actually wrote, so a revert of either half individually wouldn't be
     caught by the other. This test does: real POST → real MP3 written to
     disk by the real route → real purgeCloneArtifacts call → real
     existsSync proving the file the route wrote is actually gone. */
  describe('end-to-end: route writes a real cache file, purge actually erases it (fix wave B1)', () => {
    it('a cloned voice audition cached by the real route is erased by a real purgeCloneArtifacts sweep', async () => {
      const voiceUuid = 'purge-loop-1';
      await writeEntry({
        voiceUuid,
        name: 'Purge Loop',
        provenance: 'cloned',
        tags: [],
        pinned: false,
        engines: {},
        consent: {
          personName: 'Purge Loop',
          relationship: 'self',
          permittedUse: 'personal',
          attestedAt: '2026-01-01T00:00:00.000Z',
          attestedBy: 'me',
        },
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });

      const res = await request(app)
        .post('/api/voices/v_purge_loop/sample')
        .send({
          modelKey: 'qwen3-tts-0.6b',
          voice: {
            id: 'v_purge_loop',
            character: 'Purge Loop',
            overrideTtsVoices: {
              qwen: { name: `qwen-${voiceUuid}`, libraryUuid: voiceUuid, provenance: 'cloned' as const },
            },
          },
          text: 'End to end purge loop check.',
        });

      expect(res.status).toBe(200);
      expect(res.body.cached).toBe(false);

      /* The real file the real route just wrote to the real (tempdir) audio
         cache — not a mock call-arg assertion. */
      const fileName = res.body.url.split('/').pop() as string;
      const filePath = join(audioDir, fileName);
      expect(existsSync(filePath)).toBe(true);

      /* Sidecar is unreachable in this test env — purgeCloneArtifacts treats
         that as non-fatal (best-effort evict), so stubbing fetch here just
         avoids a real, slow, doomed-to-fail network attempt; it isn't load-
         bearing for the assertion below. */
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));
      try {
        await purgeCloneArtifacts(voiceUuid);
      } finally {
        vi.unstubAllGlobals();
      }

      /* The file the route wrote is now actually gone from disk. This is
         exactly the assertion that fails if routes/voice-sample.ts's
         cache-scope fix (caching a cloned voice under `qwen-<uuid>` /
         `xtts-<uuid>` instead of the character id) is reverted: without it,
         the file above would be cached under `v_purge_loop-...`, a prefix
         purgeCloneArtifacts's sweep (scoped to `qwen-<uuid>`/`xtts-<uuid>`)
         never matches, so it would still exist here. */
      expect(existsSync(filePath)).toBe(false);
    });
  });
});

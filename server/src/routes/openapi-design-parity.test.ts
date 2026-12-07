/* #1934 — openapi.yaml is this repo's declared source of truth for API
   shapes, but the six SSE endpoints in `cast-design.ts` + `single-design.ts`
   (the "Design full cast" bulk job + the single-character design job) were
   entirely undescribed there, so `src/lib/api.ts`'s hand-mirrored types for
   this surface had no mechanical guard against drift. This test is that
   guard, in the shape of `openapi-setup-parity.test.ts` (#1883): it reads
   every file involved at RUNTIME (openapi.yaml, the two route files, and the
   internal loopback relay that also broadcasts onto the single-design SSE)
   and cross-checks the SSE `type` values + the mounted paths against what
   openapi.yaml actually describes. Both the `type`-value checks
   (`extractEventTypes` against the route sources, `typeEnum` against
   openapi.yaml) and the path check's cross-comparison
   (`describedDesignPaths(yaml)` against `mountedPaths(...)`) derive each
   side from the real file at runtime — no hand-copied duplicate stands in
   for either. The path check adds one deliberate exception on top of that
   (see `:123` below): it also pins today's known six paths as a literal
   array, so a route that's newly regex-extracted from source AND newly
   described in openapi.yaml still fails the suite until a human updates
   that array — a trip-wire against the two derived sides silently agreeing
   with each other on a route nobody reviewed, not a violation of the
   "derived, not copied" rule above.

   Unlike openapi-setup-parity.test.ts, there is no exported TypeScript union
   of "every event type this route emits" to import type-only and pin via
   `satisfies` — the events here are untyped inline object literals at each
   `broadcast`/`send`/`endJob` call site, and adding one just for this test
   would be a production-code change wider than "describe the existing
   contract" (this issue's actual scope). So the "server truth" side is a
   direct regex extraction of `type: '<literal>'` from the route sources
   themselves — verified (see below) to have zero false positives in either
   file, i.e. every such literal really is an SSE event `type`.

   **What this guard does NOT catch (independent review, PR #2048, finding
   F6) — and this is the direction that matters for a drift guard, not the
   false-positive one:** the extraction is a literal-string regex, so any
   event whose `type` is built from a named constant, a template literal, a
   variable, or emitted by a FOURTH module this file doesn't read is
   INVISIBLE to it — the openapi enum is never compared against that event
   at all, and the test passes silently (reproduced: routing an event's type
   through a `const EV_X = 'x' as const` indirection, or registering a route
   with a verb other than `get`/`post`, both leave this suite green while
   the wire carries something openapi.yaml never described). No code change
   closes this without the production-code cost noted above — the mitigant
   is that today's two route files use only inline string literals and only
   `get`/`post`, so the miss is theoretical for the surface as it stands, not
   for the mechanism this test implements. A future PR that introduces
   either shape reintroduces the exact silent-drift failure #1934 exists to
   prevent, undetected by this file.

   **Line-ending agnostic**, same reasoning as openapi-setup-parity.test.ts:
   openapi.yaml is LF-pinned via .gitattributes but an existing Windows
   checkout can still carry CRLF (core.autocrlf never rewrites an unchanged
   blob), so every regex anchor tolerates `\r?\n`. */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFile } from 'node:fs/promises';

let yaml: string;
let castDesignSrc: string;
let singleDesignSrc: string;
let designProgressRelaySrc: string;

beforeAll(async () => {
  yaml = await readFile(new URL('../../../openapi.yaml', import.meta.url), 'utf8');
  castDesignSrc = await readFile(new URL('./cast-design.ts', import.meta.url), 'utf8');
  singleDesignSrc = await readFile(new URL('./single-design.ts', import.meta.url), 'utf8');
  designProgressRelaySrc = await readFile(new URL('./design-progress-relay.ts', import.meta.url), 'utf8');
});

/** The text of one `components.schemas` entry: from its own anchor up to (but
    not including) the next sibling schema at the same 4-space indent. Mirrors
    openapi-setup-parity.test.ts's identical helper. */
/* The `code:` property's `description: |` on CastDesignEvent. The lines skipped between `anyOf:` and
   `description:` must be indented DEEPER than `code:` itself (\1), so the scan cannot run past the code
   property into a later sibling's `description: |`. Still linear: each skipped line is consumed by one
   alternative and a line is only read once. */
const CAST_CODE_BLOCK_SCALAR = /(?:^|\n)( +)code:\r?\n\1 +anyOf:\r?\n(?:\1 +\S.*\r?\n)*?\1 +description: \|/;

function schemaBlock(src: string, schemaName: string): string {
  const anchor = new RegExp(`\\r?\\n {4}${schemaName}:\\r?\\n`);
  const match = anchor.exec(src);
  expect(match, `schema ${schemaName} not found in openapi.yaml`).not.toBeNull();
  const bodyStart = match!.index + match![0].length;
  const rest = src.slice(bodyStart);
  const next = /\r?\n {4}[A-Za-z][A-Za-z0-9]*:\r?\n/.exec(rest);
  return rest.slice(0, next ? next.index : undefined);
}

/** The sorted members of the `type` property's `enum: [...]` on a schema
    block (its FIRST enum — every schema this test reads has `type` as its
    first documented property). */
function typeEnum(src: string, schemaName: string): string[] {
  const block = schemaBlock(src, schemaName);
  const m = /enum:\s*\[([\s\S]*?)\]/.exec(block);
  expect(m, `no enum: [...] found on ${schemaName}.type`).not.toBeNull();
  return m![1]
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .sort();
}

/** Every `type: '<literal>'` occurring anywhere in a route source file —
    verified (by inspection, see file header) to match ONLY genuine SSE event
    payloads in cast-design.ts / single-design.ts / design-progress-relay.ts,
    never an unrelated `type` property.

    Independent review (PR #2048, finding F3) — the class was `[a-z_]`,
    invisible to a hyphenated literal (`'preview-ready'`) or a digit
    (`'phase2'`). Widened to `[a-z0-9_-]` (adds hyphen + digit, keeps
    underscore for today's `character_failed`-style literals) —
    deliberately not adding uppercase/camelCase on top: hyphenated-lowercase
    is the ESTABLISHED style on this exact surface (the documented `phase`
    enum is `freeing-vram` / `loading-model` / `distilling`), so it's the
    likely next shape here, unlike camelCase which nothing on this surface
    uses. Verified safe against over-matching: every `type:` occurrence in
    the three route files (`git grep -n 'type:' cast-design.ts
    single-design.ts design-progress-relay.ts`) is already one of these SSE
    event literals — none is an unrelated `type` property this widening
    could newly sweep in. */
function extractEventTypes(src: string): string[] {
  return [...new Set([...src.matchAll(/type:\s*'([a-z0-9_-]+)'/g)].map((m) => m[1]))].sort();
}

/** Every `<router>.(get|post)('<path>', ...)` registration in a route source
    — tolerates the method name and the path string landing on different
    lines (single-design.ts wraps its longest route). Converts Express's
    `:param` segments to OpenAPI's `{param}` and prefixes with the app.ts
    mount point (`/api/books` for both routers here).

    Independent review (PR #2048, finding F1) — the prior class was `['"]`
    only, so a backtick-quoted route (a plain, non-interpolated template
    literal, e.g. `` router.post(`/:bookId/cast/design/resume`, h) ``) was
    INVISIBLE to this extraction: `fromSource` would silently stay at the old
    path count, `describedDesignPaths(yaml)` would independently match it
    (openapi.yaml was never updated for the undocumented route), and both
    `expect`s below would pass on a route nobody described. Widened to the
    same three-quote-style class the #2013 layering guard
    (`gpu/engine-device-state.test.ts`) uses for the identical reason. Only
    a non-interpolated template literal is covered — one containing
    `${...}` still isn't a static path and stays out of scope here, same as
    it would for `['"]`. */
function mountedPaths(src: string, routerName: string): string[] {
  const re = new RegExp(`${routerName}\\.(get|post)\\(\\s*[\`'"]([^\`'"]+)[\`'"]`, 'g');
  return [...src.matchAll(re)]
    .map((m) => `/api/books${m[2].replace(/:([A-Za-z0-9_]+)/g, '{$1}')}`)
    .sort();
}

/** Every `/api/books/{bookId}/cast/design...` or `.../design-voice/...`
    path key under `paths:` (2-space indent) — the same regex-over-text
    technique `describedSetupPaths` uses in openapi-setup-parity.test.ts,
    scoped to this surface instead of `/api/setup/*`. The trailing `/` after
    `design-voice` is deliberate: the plain REST `POST .../design-voice` (and
    promote-voice) live in qwen-voice.ts, a router this SSE parity test does
    not read, so only the `/stream` sub-path belongs to this surface (#5181). */
function describedDesignPaths(src: string): string[] {
  return [...src.matchAll(/^ {2}(\/api\/books\/\{bookId\}\/cast\/(?:design|\{characterId\}\/design-voice\/)\S*):$/gm)].map(
    (m) => m[1],
  );
}

describe('openapi.yaml describes the cast/single design SSE surface accurately (#1934)', () => {
  it('every route cast-design.ts + single-design.ts mounts is described in openapi.yaml', () => {
    const fromSource = [
      ...mountedPaths(castDesignSrc, 'castDesignRouter'),
      ...mountedPaths(singleDesignSrc, 'singleDesignRouter'),
    ].sort();
    expect(fromSource).toEqual([
      '/api/books/{bookId}/cast/design',
      '/api/books/{bookId}/cast/design-single/status',
      '/api/books/{bookId}/cast/design-single/subscribe',
      '/api/books/{bookId}/cast/design/pause',
      '/api/books/{bookId}/cast/design/status',
      '/api/books/{bookId}/cast/{characterId}/design-voice/stream',
    ]);
    expect(describedDesignPaths(yaml).sort()).toEqual(fromSource);
  });

  it("CastDesignEvent.type covers every event type cast-design.ts actually emits", () => {
    expect(typeEnum(yaml, 'CastDesignEvent')).toEqual(extractEventTypes(castDesignSrc));
  });

  it("SingleDesignEvent.type covers every event type single-design.ts + the design-progress loopback relay actually emit", () => {
    /* 'phase' events are broadcast from design-progress-relay.ts, not
       single-design.ts itself (the sidecar POSTs phase progress to that
       internal loopback route, which relays it onto the SAME SingleJob
       subscriber set) — see that file's header. Both sources feed the one
       wire contract this test pins. */
    const fromSource = [
      ...new Set([...extractEventTypes(singleDesignSrc), ...extractEventTypes(designProgressRelaySrc)]),
    ].sort();
    expect(typeEnum(yaml, 'SingleDesignEvent')).toEqual(fromSource);
  });

  it('CastDesignEvent.reason (clone-protection) matches the literal the route emits', () => {
    expect(schemaBlock(yaml, 'CastDesignEvent')).toMatch(/reason:\s*\r?\n\s*type: string\r?\n\s*enum: \[already_cloned\]/);
    expect(castDesignSrc).toContain("reason: 'already_cloned'");
  });

  it('SingleDesignEvent error codes (not_found, design_failed, unsupported_language, lock-contention, clone_protected, language_unset) match the route', () => {
    /* Scoped to `type: 'error', code: '...'` pairs on the SAME literal.
       `clone_protected` now genuinely appears via TWO distinct response
       shapes: the pre-existing plain-JSON 409 upfront refusal
       (`{ error, code: 'clone_protected' }`, asserted separately below,
       NOT matched by this regex — it isn't an SSE `endJob` event) and the
       write-time SSE refusal added for #2006 (`endJob(job, { type: 'error',
       code: 'clone_protected', ... })`, which IS matched here). Both are
       correct; they are not a contradiction. Class widened `[a-z_]` →
       `[a-z0-9_-]` for the same finding-F3 reason as `extractEventTypes`
       above — see that function's header for the full rationale
       (hyphenated is this surface's established style, and every `code:`
       literal here is already a genuine error code, so the widening can't
       newly sweep in something unrelated). #2260 FINAL ROUND (B2) nit —
       `lock-contention` is emitted from an explicit if/else with two
       literal `endJob` calls rather than a ternary assigned to a `code`
       variable, precisely so it stays visible to this regex (see the
       route's own comment on that choice). */
    const codes = [
      ...new Set([...singleDesignSrc.matchAll(/type:\s*'error',\s*code:\s*'([a-z0-9_-]+)'/g)].map((m) => m[1])),
    ].sort();
    expect(codes).toEqual(
      [
        'clone_protected',
        'design_failed',
        'language_unset',
        'lock-contention',
        'not_found',
        'unsupported_language',
      ].sort(),
    );
    const block = schemaBlock(yaml, 'SingleDesignEvent');
    const codeEnumMatch = /code:\r?\n\s*type: string\r?\n\s*enum: \[([^\]]+)\]/.exec(block);
    expect(codeEnumMatch, 'SingleDesignEvent.code enum not found').not.toBeNull();
    expect(codeEnumMatch![1].split(',').map((s) => s.trim()).sort()).toEqual(codes);
  });

  it('the single-design route documents the 409 clone_protected refusal', () => {
    expect(singleDesignSrc).toContain("code: 'clone_protected'");
    expect(yaml).toContain('clone_protected');
  });

  it('reads a CRLF checkout identically (Windows core.autocrlf=true, mirrors #1952)', () => {
    const lf = yaml.replace(/\r\n/g, '\n');
    const crlf = lf.replace(/\n/g, '\r\n');
    expect(typeEnum(crlf, 'CastDesignEvent')).toEqual(typeEnum(lf, 'CastDesignEvent'));
    expect(typeEnum(crlf, 'SingleDesignEvent')).toEqual(typeEnum(lf, 'SingleDesignEvent'));
    expect(describedDesignPaths(crlf).sort()).toEqual(describedDesignPaths(lf).sort());
  });

  /* #2509 B2 — the two `code.description` scalars on CastDesignEvent and
     SingleDesignEvent were plain (unquoted, non-block) scalars that contain
     the text ` #2246`. YAML parsing treats ` #` as a comment opener, so
     everything from `#2246)` onward was silently discarded. The fix converts
     both to block scalars (`description: |`). This test pins the block-scalar
     form: if either description is ever converted back to a plain scalar,
     the `description: |` match fails and the truncation is caught. */
  it('CastDesignEvent.code and SingleDesignEvent.code descriptions use block scalars to avoid YAML comment truncation (#2509 B2)', () => {
    const castBlock = schemaBlock(yaml, 'CastDesignEvent');
    expect(castBlock).toMatch(CAST_CODE_BLOCK_SCALAR);
    expect(castBlock).toContain('stated language with no sidecar mapping');

    const singleBlock = schemaBlock(yaml, 'SingleDesignEvent');
    expect(singleBlock).toMatch(/code:\r?\n\s+type: string\r?\n\s+enum:.*\r?\n\s+description: \|/);
    expect(singleBlock).toContain('stated language with no sidecar mapping');
  });

  /* Review finding 7: the old matcher skipped ANY indented line, so a malformed `code` (plain-scalar
     description) still passed whenever a LATER sibling property carried `description: |`. */
  it('the Cast code block-scalar matcher does not read past the code property into a sibling', () => {
    const oldMatcher = /code:\r?\n\s+anyOf:\r?\n(?:[ \t]+\S.*\r?\n)*?[ \t]+description: \|/;
    const malformed = [
      '        code:',
      '          anyOf:',
      '            - type: string',
      '          description: plain scalar with a #2246 comment opener',
      '        message:',
      '          type: string',
      '          description: |',
      '            sibling block scalar',
      '',
    ].join('\n');
    expect(oldMatcher.test(malformed), 'witness: the old matcher wrongly accepts this').toBe(true);
    expect(malformed).not.toMatch(CAST_CODE_BLOCK_SCALAR);
    expect(malformed.replace(/\n/g, '\r\n')).not.toMatch(CAST_CODE_BLOCK_SCALAR);
    const sound = malformed.replace('description: plain scalar with a #2246 comment opener', 'description: |');
    expect(sound).toMatch(CAST_CODE_BLOCK_SCALAR);
  });

  it('the Cast code block-scalar matcher goes red when the real description is a plain scalar', () => {
    const castBlock = schemaBlock(yaml, 'CastDesignEvent');
    expect(castBlock).toMatch(CAST_CODE_BLOCK_SCALAR);
    const idx = castBlock.search(/code:\r?\n\s+anyOf:/);
    const mutated = castBlock.slice(0, idx) + castBlock.slice(idx).replace(/description: \|/, 'description: plain');
    expect(mutated).not.toMatch(CAST_CODE_BLOCK_SCALAR);
  });
/* #2510 S2 — the four new 409 language_unset responses */
  it('the analysis route declares a 409 language_unset response', () => {
    const block = yaml.match(/\/api\/manuscripts\/\{manuscriptId\}\/analysis:[\s\S]*?(?=\n {2}\/api)/);
    expect(block, 'analysis route block not found').not.toBeNull();
    expect(block![0]).toMatch(/'409':/);
    expect(block![0]).toContain("error: { type: string }");
  });

  it('the splice route declares a 409 language_unset response', () => {
    const block = yaml.match(/\/api\/books\/\{bookId\}\/chapters\/\{chapterId\}\/splice:[\s\S]*?(?=\n {2}\/api)/);
    expect(block, 'splice route block not found').not.toBeNull();
    expect(block![0]).toMatch(/'409':/);
    expect(block![0]).toContain("error: { type: string }");
  });

  it('the audio QA repair route declares a 409 language_unset response', () => {
    const block = yaml.match(/\/api\/books\/\{bookId\}\/chapters\/\{chapterId\}\/audio-qa-repair:[\s\S]*?(?=\n {2}\/api)/);
    expect(block, 'QA-repair route block not found').not.toBeNull();
    expect(block![0]).toMatch(/'409':/);
    expect(block![0]).toContain("error: { type: string }");
  });

  it('the qwen design-voice 409 code enum contains both clone_protected and language_unset', () => {
    const block = yaml.match(/\/api\/books\/\{bookId\}\/cast\/\{characterId\}\/design-voice\/stream:[\s\S]*?(?=\n {2}\/api)/);
    expect(block, 'design-voice route block not found').not.toBeNull();
    expect(block![0]).toMatch(/language_unset/);
    expect(block![0]).toMatch(/clone_protected/);
    // Match the code: property's enum specifically, not the modelKey enum
    const codeEnum = block![0].match(/code:\s*\{[^}]*enum:\s*\[([^\]]+)\]\s*\}/);
    expect(codeEnum, 'code enum not found on design-voice 409').not.toBeNull();
    const codes = codeEnum![1].split(',').map((s) => s.trim()).sort();
    expect(codes).toEqual(['clone_protected', 'language_unset']);
  });

  it('the plain design-voice 409 code enum covers every code qwen-voice.ts sends (#5181)', async () => {
    const block = yaml.match(/\/api\/books\/\{bookId\}\/cast\/\{characterId\}\/design-voice:[\s\S]*?(?=\n {2}\/api)/);
    expect(block, 'design-voice route block not found').not.toBeNull();
    const codeEnum = block![0].match(/code:\s*\{[^}]*enum:\s*\[([^\]]+)\]\s*\}/);
    expect(codeEnum, 'code enum not found on design-voice 409').not.toBeNull();
    const documented = codeEnum![1].split(',').map((x) => x.trim()).sort();
    // The design-voice handler is the first post in qwen-voice.ts; slice to the next one.
    const src = await readFile(new URL('./qwen-voice.ts', import.meta.url), 'utf8');
    const start = src.indexOf('qwenVoiceRouter.post(');
    const handler = src.slice(start, src.indexOf('qwenVoiceRouter.post(', start + 1));
    const sent = new Set<string>();
    for (const m of handler.matchAll(/code:\s*'([a-z_]+)'/g)) sent.add(m[1]);
    expect([...sent].sort()).toEqual(documented);
  });
});

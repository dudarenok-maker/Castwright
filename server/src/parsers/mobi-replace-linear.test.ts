/* #5765 (part 1) - the legacy `Mobi.replace` hook cuts the chapter at its last
   `>` three times: before our image drop, before our audio/video drop, and
   before the library's three passes, each pass running on the head only. A
   malformed tail (a run of openers with no `>` after it) made each pass
   rescan to the end of the text from every opener. This file is a sibling
   of mobi-library-patch.test.ts: that file's `vi.resetModules` / `doMock`
   structure rebuilds the module per case, and these tests want one patched
   library prototype for the whole file.

   - (a) a seeded differential against the ORIGINAL behaviour as an oracle;
   - (b) timing through `parseMobi` at extractor versions 1-3;
   - (c) named mutant cases. */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { initMobiFile } from '@lingo-reader/mobi-parser';
import { bestMs } from '../test-utils/best-ms.js';
import { buildMinimalMobi } from './minimal-mobi.js';
import { dropUnresolvableAvMedia, dropUnresolvableImages, ensureMobiLibraryTolerant, throughLastGt } from './mobi-library-patch.js';
import { parseMobi } from './mobi.js';

/* The library's stub `this`: the three regexes are those of index.node.mjs:1175-1177,
   `loadResource` returns a deterministic string and records its argument. */
interface Stub {
  calls: number[];
  recindexReg: RegExp;
  mediarecindexReg: RegExp;
  fileposReg: RegExp;
  loadResource(n: number): string;
}
function makeStub(): Stub {
  const calls: number[] = [];
  return {
    calls,
    recindexReg: /recindex=["']?(\d+)["']?/,
    mediarecindexReg: /mediarecindex=["']?(\d+)["']?/,
    fileposReg: /filepos=["']?(\d+)["']?/,
    loadResource(n: number) {
      calls.push(n);
      return `res${n}`;
    },
  };
}

/* The ORIGINAL whole-string `dropUnresolvableMedia`, verbatim from origin/main. */
function originalDrop(html: string): string {
  return html
    .replace(/<img[^>]*>/g, (tag) => (/recindex=["']?\d+["']?/.test(tag) ? tag : ''))
    .replace(/<(?:video|audio)[^>]*>/g, (tag) => (/recindex=["']?\d+["']?/.test(tag) ? tag : ''));
}

/* The library's legacy `replace` body, verbatim (index.node.mjs:1338-1370), run on a stub. */
function originalReplace(this: Stub, html: string): { html: string; css: never[] } {
  html = html.replace(/<img[^>]*>/g, (matched) => {
    const recindex = matched.match(this.recindexReg)![1];
    const url = this.loadResource(Number.parseInt(recindex));
    return matched.replace(this.recindexReg, `src="${url}"`);
  });
  html = html.replace(/<(video|audio)[^>]*>/g, (matched) => {
    const mediarecindex = matched.match(this.recindexReg)![1];
    const mediaUrl = this.loadResource(Number.parseInt(mediarecindex));
    matched = matched.replace(this.mediarecindexReg, `src="${mediaUrl}"`);
    const recindex = matched.match(this.recindexReg)?.[1];
    if (recindex) {
      const posterUrl = this.loadResource(Number.parseInt(recindex));
      matched = matched.replace(this.recindexReg, `poster="${posterUrl}"`);
    }
    return matched;
  });
  html = html.replace(/<a[^>]*>/g, (matched) => {
    const fileposMatch = matched.match(this.fileposReg);
    if (!fileposMatch) return matched;
    const filepos = fileposMatch[1];
    return matched.replace(this.fileposReg, `href="filepos:${filepos}"`);
  });
  return { html, css: [] };
}

type Outcome = { html: string; css: unknown; calls: number[] } | { threw: true; calls: number[] };

function run(replace: (this: Stub, html: string) => unknown, input: string): Outcome {
  const stub = makeStub();
  try {
    const r = replace.call(stub, input) as { html: string; css: unknown };
    return { html: r.html, css: r.css, calls: stub.calls };
  } catch {
    return { threw: true, calls: stub.calls };
  }
}
const oracle = (input: string): Outcome => run(function (this: Stub, h) { return originalReplace.call(this, originalDrop(h)); }, input);

let scratch: string;
let patched: (this: Stub, html: string) => unknown;

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'mobi-replace-linear-'));
  await ensureMobiLibraryTolerant(scratch);
  const probe = await initMobiFile(new Uint8Array(buildMinimalMobi('<p>x</p>')), scratch);
  patched = (Object.getPrototypeOf(probe) as { replace: typeof patched }).replace;
  (probe as unknown as { destroy(): void }).destroy();
});
afterAll(async () => {
  await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const hook = (input: string): Outcome => run(patched, input);

/* mulberry32: a small seeded PRNG, so the differential is the same on every run. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TOKENS = [
  '<a', '<a ', '<a filepos=0000001234>', '<a filepos="5">', '<a href="x">', '</a>',
  '<img recindex="3">', '<img recindex=7 alt="x">', '<img>', '<img alt="y">', '<img',
  '<video recindex=2 mediarecindex=4>', '<video mediarecindex=4 recindex=9>', '<video>', '<video',
  '<audio recindex=5>', '<audio>', '<audio',
  '>', '<', '<<', '>>', '<p>', '</p>', 'text ', ' ', '\n', '&amp;', 'recindex=1', 'filepos=1',
];
const RUNS = ['<a', '<img', '<video', '<audio', '<a ', '<p', '<', '<a<img'];

function soup(rand: () => number): string {
  const n = Math.floor(rand() * 24);
  let s = '';
  for (let i = 0; i < n; i++) {
    const r = rand();
    if (r < 0.08) s += RUNS[Math.floor(rand() * RUNS.length)]!.repeat(1 + Math.floor(rand() * 120));
    else s += TOKENS[Math.floor(rand() * TOKENS.length)]!;
  }
  return s;
}

describe('the legacy MOBI replace hook equals the original passes (#5765)', () => {
  it('throughLastGt cuts after the last `>`', () => {
    expect(throughLastGt('')).toEqual({ head: '', tail: '' });
    expect(throughLastGt('abc')).toEqual({ head: '', tail: 'abc' });
    expect(throughLastGt('>')).toEqual({ head: '>', tail: '' });
    expect(throughLastGt('a>b>c')).toEqual({ head: 'a>b>', tail: 'c' });
    expect(throughLastGt('<a<a')).toEqual({ head: '', tail: '<a<a' });
  });

  it('the per-pass drops keep the tags the library can resolve and drop the rest', () => {
    expect(dropUnresolvableImages('<img alt=1><img recindex=1><video>')).toBe('<img recindex=1><video>');
    expect(dropUnresolvableAvMedia('<img alt=1><video><audio recindex=2><video>')).toBe('<img alt=1><audio recindex=2>');
  });

  const EDGES = [
    '', '>', '<', '<a', '<a>', '<img', '<img>', '<img recindex=1>', '>x', 'x<', '>>>', '<<<',
    '<a filepos=1',
    '<a filepos=1>',
    '<a<a<a filepos=1>',
    '<img recindex=1><img recindex=2',
    '<img alt=1><img alt=2',
    '<p>x</p><img recindex=2',
    '<video recindex=2 mediarecindex=4>tail<video recindex=2 mediarecindex=4',
    '<a'.repeat(300),
    '<img'.repeat(300),
    `<p>x</p>${'<a'.repeat(300)}`,
    `<a filepos=3>${'<img'.repeat(50)}>${'<a'.repeat(50)}`,
    `${'<video'.repeat(40)}>`,
    '<a href="a>b">c',
    '<img recindex=1 alt="a>b" recindex=2>',
    /* the last `>` belongs to a tag a drop deletes */
    `${'<a'.repeat(300)}<img alt=x>The end.`,
    `${'<a '.repeat(300)}<video>The end.`,
    `${'<video'.repeat(300)}<img alt=x>The end.`,
    `<a filepos=1>${'<img'.repeat(50)}<audio>${'<a'.repeat(50)}<img alt=x><video>t`,
    '<img alt=x><video>',
    '<p>x</p><img alt=x>',
    '<a<img alt=x>',
    '<img recindex=1><a<img alt=x>',
  ];

  it.each(EDGES.map((e) => [JSON.stringify(e.length > 60 ? `${e.slice(0, 57)}...` : e), e] as const))(
    'edge case %s',
    (_name, input) => {
      expect(hook(input)).toEqual(oracle(input));
    },
  );

  it('matches the oracle on 24,000 seeded token-soup inputs (html, css and the loadResource call list)', () => {
    const rand = prng(5765);
    for (let i = 0; i < 24_000; i++) {
      const input = soup(rand);
      const want = oracle(input);
      const got = hook(input);
      if (JSON.stringify(got) !== JSON.stringify(want)) {
        expect(got, `input #${i}: ${JSON.stringify(input)}`).toEqual(want);
      }
    }
  });

  /* Inputs whose last `>` belongs to a droppable media tag (or to a run of them),
     behind a run of openers: the shape the multi-cut exists for. */
  it('matches the oracle on 8,000 seeded inputs ending in droppable media tags', () => {
    const rand = prng(57650);
    const DROPPABLE = ['<img>', '<img alt=x>', '<video>', '<audio alt="y">', '<video mediarecindex=4>'];
    for (let i = 0; i < 8_000; i++) {
      let input = soup(rand);
      const n = 1 + Math.floor(rand() * 3);
      for (let k = 0; k < n; k++) {
        if (rand() < 0.5) input += RUNS[Math.floor(rand() * RUNS.length)]!.repeat(1 + Math.floor(rand() * 40));
        input += DROPPABLE[Math.floor(rand() * DROPPABLE.length)]!;
        if (rand() < 0.5) input += TOKENS[Math.floor(rand() * TOKENS.length)]!;
      }
      const want = oracle(input);
      const got = hook(input);
      if (JSON.stringify(got) !== JSON.stringify(want)) {
        expect(got, `input #${i}: ${JSON.stringify(input)}`).toEqual(want);
      }
    }
  });
});

/* (c) named mutants */
describe('the legacy MOBI replace hook cuts at the last `>` exactly (#5765)', () => {
  it('leaves a tag whose `>` never comes byte for byte', () => {
    const input = '<p>x</p><a filepos=1 title="abc';
    const out = hook(input);
    expect(out).toEqual({ html: input, css: [], calls: [] });
    expect(out).toEqual(oracle(input));
  });

  it('resolves an <img> before the last `>`, and neither resolves nor drops one after it', () => {
    const input = '<p><img recindex=1></p><img recindex=2 alt="x"';
    const out = hook(input);
    expect(out).toEqual({ html: '<p><img src="res1"></p><img recindex=2 alt="x"', css: [], calls: [1] });
    expect(out).toEqual(oracle(input));
    const unresolvable = '<p>x</p><img alt=1';
    expect(hook(unresolvable)).toEqual({ html: unresolvable, css: [], calls: [] });
  });

  it('calls loadResource in the same order as the oracle', () => {
    const input =
      '<img recindex=5><video mediarecindex=2 recindex=9><img recindex=1><audio recindex=4>tail<img recindex=8';
    const out = hook(input);
    expect(out).toEqual(oracle(input));
    expect((out as { calls: number[] }).calls).toEqual([5, 1, 2, 9, 4, 4]);
  });
});

/* (b) timing through parseMobi, v1-v3 */
describe('parseMobi - a malformed legacy-MOBI chapter tail stays linear at every extractor version (#5765)', () => {
  const BUDGET_MS = 500;
  const doc = (tail: string) => `<html><head></head><body><p>It began.</p>${tail}`;
  const parse = (html: string, v: number) =>
    parseMobi(buildMinimalMobi(html), { fileName: 'x.mobi', extractorVersion: v, scratchDir: scratch });

  /* Untimed warm-up: the first parse in a process pays module load, JIT and lazy regex
     compilation, which is not the linear-scan property under test (#5875). */
  beforeAll(async () => {
    for (const v of [1, 2, 3]) await parse(doc(''), v);
  });

  const cases: [string, string][] = [
    ['`<a` x40000', '<a'.repeat(40000)],
    ['`<img` x40000', '<img'.repeat(40000)],
    ['`<video` x30000', '<video'.repeat(30000)],
    ['140,000 characters of `<p<a ` at the end', '<p<a '.repeat(28000)],
    /* The last `>` belongs to a tag the media drop deletes, so the cut must be
       taken again after each drop. */
    ['`<a` x40000 then a droppable `<img alt=x>`', '<a'.repeat(40000) + '<img alt=x>The end.'],
    ['`<a ` x40000 then a droppable `<video>`', '<a '.repeat(40000) + '<video>The end.'],
    ['`<video` x30000 then a droppable `<img alt=x>`', '<video'.repeat(30000) + '<img alt=x>The end.'],
  ];

  it.each(cases.flatMap(([name, tail]) => [1, 2, 3].map((v) => [name, v, tail] as const)))(
    '%s, extractor v%i',
    async (_name, v, tail) => {
      const html = doc(tail);
      let out!: Awaited<ReturnType<typeof parseMobi>>;
      const ms = await bestMs(async () => {
        out = await parse(html, v);
      }, BUDGET_MS);
      expect(out.chapters.length).toBeGreaterThanOrEqual(1);
      expect(ms, `v${v}`).toBeLessThan(BUDGET_MS);
    },
    60_000,
  );
});

// Scanner behind scripts/tests/rm-retries-guard.test.mjs (#5975).
//
// Finds recursive directory deletes (`rmSync` / `rm` / `rmdirSync` / `rmdir`
// with `recursive`) whose options carry no `maxRetries`. On Windows a process
// briefly holding a file in a temp dir is enough to make a bare recursive
// delete throw EBUSY / EPERM / ENOTEMPTY in test teardown; `maxRetries` makes
// Node retry it (#5973 / #5977 fixed the first 30 sites by hand).
//
// `findBareRecursiveRm` is a pure function over file text, so the guard test
// can feed planted source; `scanRepo` is what scripts/check-rm-retries.mjs runs.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Blank out comments (and, when `strings` is true, string / template-literal
    contents) with spaces, keeping length and newlines so offsets still line up.
    A quote-to-quote walker: it does NOT understand regex literals containing
    quotes, which is one of the guard's listed blind spots. */
export function blank(src, strings) {
  const out = src.split('');
  const n = src.length;
  let i = 0;
  const wipe = (from, to) => {
    for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' ';
  };
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '/') {
      const e = src.indexOf('\n', i);
      const end = e === -1 ? n : e;
      wipe(i, end);
      i = end;
    } else if (c === '/' && d === '*') {
      const e = src.indexOf('*/', i + 2);
      const end = e === -1 ? n : e + 2;
      wipe(i, end);
      i = end;
    } else if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < n && src[j] !== c) {
        if (src[j] === '\\') j += 1;
        else if (c !== '`' && src[j] === '\n') break;
        j += 1;
      }
      if (strings) wipe(i + 1, j);
      i = j + 1;
    } else {
      i += 1;
    }
  }
  return out.join('');
}

const CALL_RE = /(?<![\w$])(?:[\w$]+\s*\.\s*)*(rmSync|rmdirSync|rm|rmdir)\s*\(/g;

/** Index just past the `)` matching the `(` at `open`, over blanked text. */
function matchParen(masked, open) {
  let depth = 0;
  for (let k = open; k < masked.length; k++) {
    if (masked[k] === '(') depth += 1;
    else if (masked[k] === ')') {
      depth -= 1;
      if (depth === 0) return k + 1;
    }
  }
  return -1;
}

/** Text of `const|let|var NAME = { ... }` in the file, or null. */
function objectConstText(code, masked, name) {
  const re = new RegExp(`(?:const|let|var)\\s+${name.replace(/\$/g, '\\$')}\\b[^=]*=\\s*\\{`, 'g');
  const m = re.exec(masked);
  if (!m) return null;
  const open = m.index + m[0].length - 1;
  let depth = 0;
  for (let k = open; k < masked.length; k++) {
    if (masked[k] === '{') depth += 1;
    else if (masked[k] === '}') {
      depth -= 1;
      if (depth === 0) return code.slice(open, k + 1);
    }
  }
  return null;
}

/** The argument text after the first top-level comma (empty if none). */
function afterFirstArg(args) {
  let depth = 0;
  for (let k = 0; k < args.length; k++) {
    const c = args[k];
    if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') depth -= 1;
    else if (c === ',' && depth === 0) return args.slice(k + 1);
  }
  return '';
}

/** All recursive deletes in `src` whose options lack `maxRetries`.
    Returns `{ line, start, end, text }[]` (`start`/`end` are offsets of the
    whole call expression). */
export function findBareRecursiveRm(src) {
  const code = blank(src, false);
  const masked = blank(src, true);
  const found = [];
  CALL_RE.lastIndex = 0;
  let m;
  while ((m = CALL_RE.exec(masked))) {
    const open = m.index + m[0].length - 1;
    const end = matchParen(masked, open);
    if (end === -1) continue;
    const args = code.slice(open + 1, end - 1);
    const argsMasked = masked.slice(open + 1, end - 1);
    // Options may come from a same-file const (`rmSync(d, RM_OPTS)`,
    // `{ ...RM_OPTS }`, `RM as T`, `opts ?? RM`, `c ? A : B`, `(RM)`): fold in
    // every identifier AFTER the first (path) argument that names an object
    // const. Folding all of them over-approximates (a stray identifier whose
    // const has maxRetries can suppress), which fails open, never closed.
    const rest = afterFirstArg(argsMasked);
    let text = args;
    let optionText = args.slice(args.length - rest.length);
    for (const id of rest.matchAll(/([A-Za-z_$][\w$]*)/g)) {
      const def = objectConstText(code, masked, id[1]);
      if (def) {
        text += ` ${def}`;
        optionText += ` ${def}`;
      }
    }
    if (!/\brecursive\b/.test(text)) continue;
    if (/\brecursive\s*:\s*false\b/.test(text)) continue;
    // `cfg.maxRetries` is a read of someone else's field, not an option.
    if (/(?<![.\w$])maxRetries\b/.test(optionText)) continue;
    const line = src.slice(0, m.index).split('\n').length;
    found.push({ line, start: m.index, end, text: src.slice(m.index, end).replace(/\s+/g, ' ') });
  }
  return found;
}

/** Globs (repo-root relative) of every file the guard scans. */
export const SCAN_GLOBS = [
  'e2e/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}',
  'scripts/tests/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}',
  '{server/src,src,scripts,pinokio-scripts}/**/*.{test,spec}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}',
  '{server/src,src,scripts,pinokio-scripts}/**/test-utils/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}',
  /* A test-support helper outside any test-utils dir, named explicitly: it is
     the teardown for five suites (scripts/tests/*), so a bare delete there is
     as flaky as one in a test file. Other scripts/lib files are production. */
  'scripts/lib/scratch-repo.mjs',
  /* The other test-support dir names this repo uses, and root-level test
     trees: src/test/ holds helpers and setup, skills/ holds *.test.ts. */
  '{server/src,src,scripts,pinokio-scripts}/**/{test-support,__test-helpers__}/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}',
  'src/test/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}',
  'skills/**/*.{test,spec}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}',
];

/** Scan the real tree under `root`; returns `"file:line  call"` strings. */
export async function scanRepo(root) {
  const { default: fg } = await import('fast-glob');
  const files = await fg(SCAN_GLOBS, { cwd: root, ignore: ['**/node_modules/**', '**/dist/**'] });
  const offenders = [];
  for (const f of files.sort()) {
    for (const x of findBareRecursiveRm(readFileSync(join(root, f), 'utf8'))) {
      offenders.push(`${f}:${x.line}  ${x.text}`);
    }
  }
  return { fileCount: files.length, offenders };
}

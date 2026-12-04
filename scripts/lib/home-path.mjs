// scripts/lib/home-path.mjs
//
// The one source of truth for the real-home-path guard (#4875, #4915). Shared by
// src/mocks/no-real-home-path.test.ts (matcher spellings) and
// scripts/check-home-path.mjs (the unconditional CI step), so the two cannot drift.
//
// Mock data and docs must never carry a real home folder: it would surface in
// any capture or demo, or be published with the repo. Only obviously fake
// account names are allowed.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const FAKE_NAMES = new Set(['you', 'alice', 'user', 'example']);
// System / CI accounts identify no one.
const SYSTEM_ACCOUNTS = new Set(['public', 'runner', 'runneradmin']);
export const isPlaceholder = (name) => {
  // A name can be followed by prose punctuation ("you,", "(C:\Users\you)").
  const n = name.replace(/[.,;:)\]}!?]+$/, '');
  return (
    n === '' ||
    FAKE_NAMES.has(n.toLowerCase()) ||
    SYSTEM_ACCOUNTS.has(n.toLowerCase()) ||
    /^<[^>]*>$/.test(n) ||
    n.startsWith('$')
  );
};

const SEP = String.raw`[\\/]+`;
// An account name: anything up to a separator, quote, whitespace or `&`; the
// negated class (not [A-Za-z0-9]) keeps non-ASCII names from failing open.
const NAME = String.raw`([^\\/%\s'"` + '`' + String.raw`&]+)`;
const NOT_PATH_CHAR = String.raw`(?<![\w.\-/\\])`;
const HOME_PATHS = [
  // Windows / macOS home with the capital: C:\Users\<n>, C:\\Users\\<n>, /Users/<n>
  new RegExp(`Users${SEP}${NAME}`, 'g'),
  // Case-insensitive spellings: c:\users\<n>, /c/users/<n> (Git Bash),
  // /mnt/c/users/<n> (WSL), and a bare /users/<n> at the start of a path
  // (macOS is case-insensitive). A /users/ inside a longer path (github.com/users/<x>,
  // /api/users/<x>) is not preceded by a path boundary, so it is left alone.
  new RegExp(
    `(?:[A-Za-z]:${SEP}|(?<![\\w.\\-])/(?:mnt/)?[A-Za-z]/|${NOT_PATH_CHAR}/)users${SEP}${NAME}`,
    'gi',
  ),
  // Linux home
  new RegExp(`${NOT_PATH_CHAR}/home/${NAME}`, 'g'),
  // Claude Code's projects folder name for a Windows home: C--Users-<n>-... or,
  // for a session started in the home root itself, a bare C--Users-<n>. The name
  // ends at a dash, separator, whitespace or quote, so a bare or quoted mention counts.
  new RegExp(String.raw`[A-Za-z]--users-([^-\\/\s'"` + '`' + String.raw`]+)`, 'gi'),
];

// %XX runs decoded once, so every URL-encoded spelling (any separator case,
// any non-ASCII name) is matched by the plain-text patterns above.
function decode(text) {
  return text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}

/**
 * Lengths of every non-placeholder account name found in `text`.
 * @param {string} text
 * @returns {number[]}
 */
export function realHomeNameLengths(text) {
  const out = [];
  const decoded = decode(text);
  for (const t of decoded === text ? [text] : [text, decoded]) {
    for (const re of HOME_PATHS) {
      for (const m of t.matchAll(re)) if (!isPlaceholder(m[1])) out.push(m[1].length);
    }
  }
  return out;
}

/**
 * Lengths of every non-placeholder account name in a file's raw bytes. A file is
 * never skipped for carrying a NUL: UTF-16 text (a Windows PowerShell 5.1 `>`
 * capture) is full of them, and one stray NUL must not exempt a whole doc. A
 * UTF-16 BOM selects the first decoder; anything else is scanned as UTF-8 with the
 * NULs left in. When the file has NULs it is also read as UTF-8 and as BOM-less
 * UTF-16 in both byte orders, BOM or not, so a binary file is read as noise
 * rather than trusted as clean and a BOM never exempts a differently-encoded tail.
 * @param {Buffer} bytes
 * @returns {number[]}
 */
export function realHomeNameLengthsInBytes(bytes) {
  const texts = [];
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    texts.push(bytes.subarray(2).toString('utf16le'));
    if (bytes.includes(0)) texts.push(bytes.toString('utf8'));
  } else if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    // Node has no utf16be decoder: swap16 needs an even length, so drop a trailing odd byte.
    const body = bytes.subarray(2, 2 + ((bytes.length - 2) & ~1));
    texts.push(Buffer.from(body).swap16().toString('utf16le'));
    if (bytes.includes(0)) texts.push(bytes.toString('utf8'));
  } else texts.push(bytes.toString('utf8'));
  // With NULs the file could carry more than the BOM-selected encoding: a UTF-8 or
  // odd-aligned UTF-16 tail appended to a capture (PS 5.1 Add-Content, Git Bash >>),
  // or UTF-16 written without a BOM (Node 'utf16le', cmd /U). Read the raw bytes as
  // UTF-8 (BOM files only; no-BOM already has it) and as UTF-16LE at both offsets
  // (offset 1 = BE), and keep every hit.
  if (bytes.includes(0)) {
    texts.push(bytes.toString('utf16le'), bytes.subarray(1).toString('utf16le'));
  }
  return texts.flatMap(realHomeNameLengths);
}

function walk(dir, keep) {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return walk(p, keep);
    return keep(name) ? [p] : [];
  });
}

/**
 * Everything mock mode renders: api.ts, the mock layer, the design fixtures it
 * imports, and the e2e specs that seed it through URL seams.
 * @param {string} root repo root
 */
export function mockLayerFiles(root) {
  const text = (name) => /\.(ts|tsx|json|md)$/.test(name) && !name.endsWith('.test.ts');
  return [
    join(root, 'src', 'lib', 'api.ts'),
    ...walk(join(root, 'src', 'mocks'), text),
    ...walk(join(root, 'src', 'data'), text),
    ...walk(join(root, 'e2e'), text),
  ];
}

/**
 * Docs and on-box evidence are published with the repo (#4915). Every file
 * counts, whatever its extension, and there is no exception list.
 * @param {string} root repo root
 */
export function docsFiles(root) {
  return [
    ...walk(join(root, 'docs'), () => true),
    join(root, 'server', 'tts-sidecar', 'README.md'),
  ];
}

/** Offender lines for the mock layer under `root`. */
export function scanMockLayer(root) {
  const offenders = [];
  for (const f of mockLayerFiles(root)) {
    for (const len of realHomeNameLengths(readFileSync(f, 'utf8')))
      offenders.push(`${f}: home path, name of ${len} chars`);
  }
  return offenders;
}

/** Offender lines for the docs set under `root`. */
export function scanDocs(root) {
  const offenders = [];
  for (const f of docsFiles(root)) {
    for (const len of realHomeNameLengthsInBytes(readFileSync(f)))
      offenders.push(`${f}: home path, name of ${len} chars`);
  }
  return offenders;
}

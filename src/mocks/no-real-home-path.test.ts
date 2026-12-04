import { describe, it, expect } from 'vitest';
import { dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  docsFiles,
  mockLayerFiles,
  realHomeNameLengths,
  realHomeNameLengthsInBytes,
  scanDocs,
  scanMockLayer,
} from '../../scripts/lib/home-path.mjs';

// Mock data and docs must never carry a real home folder (#4875, #4915): it would
// surface in any capture or demo. The matcher and file sets live in
// scripts/lib/home-path.mjs, shared with the unconditional CI step
// scripts/check-home-path.mjs (this test reads files at runtime, so vitest's
// --changed selection never runs it for a docs-only diff).

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('home-path matcher spellings', () => {
  it.each([
    ['capital Users, backslash', 'C:\\Users\\bob\\x'],
    ['JSON-escaped backslashes', 'C:\\\\Users\\\\bob\\\\x'],
    ['forward slashes', 'C:/Users/bob/x'],
    ['macOS', '/Users/bob/x'],
    ['macOS, lowercase', '/users/bob/x'],
    ['macOS, uppercase', '/USERS/bob'],
    ['lowercase backslash', 'c:\\users\\bob\\x'],
    ['lowercase forward slash', 'c:/users/bob/x'],
    ['Git Bash drive-less', '/c/users/bob/x'],
    ['WSL', '/mnt/c/users/bob/x'],
    ['non-ASCII name', 'C:\\Users\\Ünal\\x'],
    ['Linux home', '/home/bob/x'],
    ['URL-encoded backslash', 'C%3A%5CUsers%5Cbob%5Cx'],
    ['URL-encoded slash', 'C%3A%2Fusers%2Fbob'],
    ['URL-encoded non-ASCII first letter', 'C%3A%5CUsers%5C%C3%9Cnal%5Cx'],
    ['lowercase-hex slash, no drive', '%2fUsers%2fbob'],
    ['lowercase-hex slash, lowercase users', '%2fusers%2fbob'],
    ['Claude projects folder name', 'C--Users-bob-AppData'],
    ['Claude projects folder name, home root, bare', 'C--Users-bob'],
    ['Claude projects folder name, home root, then separator', 'C--Users-bob\\<uuid>.jsonl'],
    ['Claude projects folder name, lowercase', 'c--users-bob-x'],
    ['Claude projects folder name, backticked', 'the `C--Users-bob` folder'],
    ['Claude projects folder name, quoted', 'folder "C--Users-bob"'],
  ])('flags %s', (_label, text) => {
    expect(realHomeNameLengths(text).length).toBeGreaterThan(0);
  });

  it.each([
    ['fake name', 'C:\\Users\\you\\x'],
    ['fake name, macOS', '/Users/alice/x'],
    ['uppercase placeholder', 'c:/users/<NAME>'],
    ['angle placeholder', 'C:\\Users\\<name>\\x'],
    ['Linux fake name', '/home/you/x'],
    ['template placeholder', '/home/${user}/x'],
    ['github users URL', 'https://github.com/users/someone/projects/1'],
    ['API route', '/api/users/someone'],
    ['fake name then comma', 'see C:\\Users\\you, then'],
    ['fake name in parens', '(C:\\Users\\you)'],
    ['fake name then period', '/home/you.'],
    ['angle placeholder then period', 'C:\\Users\\<name>.'],
    ['8.3 short name placeholder', 'C:\\Users\\<LONGUS~1>'],
    ['8.3 short name with extension placeholder', 'C:\\Users\\<FIRSTN~1.LAS>'],
    ['8.3 short name placeholder, short', 'C:\\Users\\<JOS~1>\\x'],
    ['guard comment form', '/Users/<n>, C:\\Users\\<n>'],
    ['Windows Public', 'C:\\Users\\Public\\x'],
    ['CI runner', '/home/runner/work'],
    ['CI runneradmin', 'C:\\Users\\runneradmin\\x'],
    ['Claude projects folder name, fake name', 'C--Users-you-AppData'],
    ['Claude projects folder name, fake name, bare', 'C--Users-you'],
    ['Claude projects folder name, fake name, backticked', 'the `C--Users-you` folder'],
    ['Claude projects folder name, angle placeholder', 'C--Users-<name>-AppData'],
    ['Claude projects folder name, angle placeholder, bare', 'C--Users-<name>'],
    ['Claude projects folder name, lowercase fake name', 'c--users-you-x'],
  ])('allows %s', (_label, text) => {
    expect(realHomeNameLengths(text)).toEqual([]);
  });
});

describe('home-path scan of raw file bytes', () => {
  const win = String.raw`C:\Users\bob\x`;
  const utf16be = (s: string) => Buffer.from(s, 'utf16le').swap16();
  const bom = (...b: number[]) => Buffer.from(b);

  it.each([
    ['UTF-16LE with BOM', Buffer.concat([bom(0xff, 0xfe), Buffer.from(win, 'utf16le')])],
    ['UTF-16BE with BOM', Buffer.concat([bom(0xfe, 0xff), utf16be(win)])],
    ['UTF-8 text with one stray NUL', Buffer.from(`# plan\n\0\nsee ${win}\n`, 'utf8')],
    ['UTF-8 text with a NUL inside the path', Buffer.from(`${win}\0`, 'utf8')],
    [
      'non-ASCII name in UTF-16LE',
      Buffer.concat([bom(0xff, 0xfe), Buffer.from('C:\\Users\\Ünal\\x', 'utf16le')]),
    ],
    ['UTF-16LE without a BOM', Buffer.from(win, 'utf16le')],
    ['UTF-16BE without a BOM', utf16be(win)],
    [
      'UTF-16LE without a BOM, one leading byte',
      Buffer.concat([bom(0x0a), Buffer.from(win, 'utf16le')]),
    ],
    [
      'UTF-16LE with a BOM, then a UTF-8 tail',
      Buffer.concat([
        bom(0xff, 0xfe),
        Buffer.from('run log\r\n', 'utf16le'),
        Buffer.from(`${win}\r\n`, 'utf8'),
      ]),
    ],
    [
      'UTF-16LE with a BOM, then an odd-aligned UTF-16LE tail',
      Buffer.concat([
        bom(0xff, 0xfe),
        Buffer.from('run log\r\n', 'utf16le'),
        bom(0x0a),
        Buffer.from(win, 'utf16le'),
      ]),
    ],
  ])('flags %s', (_label, bytes) => {
    expect(realHomeNameLengthsInBytes(bytes).length).toBeGreaterThan(0);
  });

  it.each([
    [
      'UTF-16LE placeholder',
      Buffer.concat([bom(0xff, 0xfe), Buffer.from(String.raw`C:\Users\you\x`, 'utf16le')]),
    ],
    ['UTF-16BE placeholder', Buffer.concat([bom(0xfe, 0xff), utf16be(String.raw`C:\Users\you\x`)])],
    [
      'UTF-16LE with a BOM, then a UTF-8 placeholder tail',
      Buffer.concat([
        bom(0xff, 0xfe),
        Buffer.from('run log\r\n', 'utf16le'),
        Buffer.from(String.raw`C:\Users\you\x`, 'utf8'),
      ]),
    ],
    ['UTF-16LE without a BOM, placeholder', Buffer.from(String.raw`C:\Users\you\x`, 'utf16le')],
    [
      'NUL-carrying binary with no path',
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0x0d, 0xff, 0xfe, 0]),
    ],
  ])('allows %s', (_label, bytes) => {
    expect(realHomeNameLengthsInBytes(bytes)).toEqual([]);
  });
});

describe('mock layer has no real home paths', () => {
  it('scans a non-empty file set that includes every root', () => {
    const posix = mockLayerFiles(repo).map((f) => f.replaceAll(sep, '/'));
    expect(posix.some((f) => f.endsWith('/src/lib/api.ts'))).toBe(true);
    expect(posix.some((f) => f.includes('/src/mocks/'))).toBe(true);
    expect(posix.some((f) => f.includes('/src/data/'))).toBe(true);
    expect(posix.some((f) => f.includes('/e2e/'))).toBe(true);
  });

  it('every home path uses a fake placeholder name', () => {
    expect(scanMockLayer(repo)).toEqual([]);
  });
});

describe('docs have no real home paths', () => {
  it('scans a non-empty file set that includes docs and the sidecar README', () => {
    const posix = docsFiles(repo).map((f) => f.replaceAll(sep, '/'));
    expect(posix.some((f) => f.includes('/docs/'))).toBe(true);
    expect(posix.some((f) => f.endsWith('/server/tts-sidecar/README.md'))).toBe(true);
  });

  it('every home path uses a fake placeholder name', () => {
    expect(scanDocs(repo)).toEqual([]);
  }, 60_000);
});

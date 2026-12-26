/* #1228 — after an in-app update both `qwen-tts` and `qwen-tts-hf` can have a
   package record. These run the cleanup on a fake runtime in a temp folder. */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
// @ts-expect-error — standalone script ships no .d.ts.
import { removeStaleQwenDist } from '../../tts-sidecar/scripts/qwen-dist-cleanup.mjs';

const MODEL = 'qwen_tts/core/models/modeling_qwen3_tts.py';
const OLD_RECORD = 'qwen_tts-0.1.1.dist-info';
const HF_RECORD = 'qwen_tts_hf-0.1.1.post1.dist-info';
const OLD_FILE = 'old = True\n';
const NEW_FILE = 'new = True\n';

const roots: string[] = [];
afterEach(() => {
  for (const d of roots.splice(0))
    rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** The RECORD line pip writes: path, unpadded base64url sha256, size. */
const recordLine = (content: string) =>
  `${MODEL},sha256=${createHash('sha256').update(content).digest('base64url')},${Buffer.byteLength(content)}\r\n`;

const LAYOUTS = {
  windows: ['Lib', 'site-packages'],
  posix: ['lib', 'python3.12', 'site-packages'],
};

/** A runtime whose `qwen_tts` folder holds `installed`, with the given records
    (name -> content of the model file that record was written for). */
function makeVenv(
  installed: string,
  records: Record<string, string>,
  layout: keyof typeof LAYOUTS = 'windows',
) {
  const venv = mkdtempSync(join(tmpdir(), 'qwen-dist-'));
  roots.push(venv);
  const sp = join(venv, ...LAYOUTS[layout]);
  const model = join(sp, ...MODEL.split('/'));
  mkdirSync(dirname(model), { recursive: true });
  writeFileSync(model, installed);
  for (const [name, content] of Object.entries(records)) {
    mkdirSync(join(sp, name));
    writeFileSync(
      join(sp, name, 'RECORD'),
      `qwen_tts/__init__.py,sha256=abc,3\r\n${recordLine(content)}${name}/RECORD,,\r\n`,
    );
  }
  return { venv, sp, model };
}

const bothRecords = { [OLD_RECORD]: OLD_FILE, [HF_RECORD]: NEW_FILE };
const entries = (sp: string) => readdirSync(sp).sort();

describe.each(['windows', 'posix'] as const)('removeStaleQwenDist, %s layout', (layout) => {
  it('new files: removes the old record and nothing else', () => {
    const { venv, sp, model } = makeVenv(NEW_FILE, bothRecords, layout);
    const hfRecord = readFileSync(join(sp, HF_RECORD, 'RECORD'), 'utf8');
    expect(removeStaleQwenDist(venv)).toBe('removed-old');
    expect(entries(sp)).toEqual(['qwen_tts', HF_RECORD]);
    expect(readFileSync(model, 'utf8')).toBe(NEW_FILE);
    expect(readFileSync(join(sp, HF_RECORD, 'RECORD'), 'utf8')).toBe(hfRecord);
  });

  it('old files: removes the new record and says what to do if Qwen fails', () => {
    const { venv, sp } = makeVenv(OLD_FILE, bothRecords, layout);
    const log = vi.fn();
    expect(removeStaleQwenDist(venv, log)).toBe('removed-hf');
    expect(entries(sp)).toEqual(['qwen_tts', OLD_RECORD]);
    expect(log).toHaveBeenCalledWith(
      expect.stringMatching(/if Qwen fails to load, use Repair on its card/),
    );
  });
});

describe('removeStaleQwenDist', () => {
  it('reads the RECORD hash as pip writes it', () => {
    const { venv, sp } = makeVenv('hello\n', bothRecords);
    writeFileSync(
      join(sp, HF_RECORD, 'RECORD'),
      `${MODEL},sha256=WJG1tSLV3whtD_CxEPvZ0hu0_HFjrzTQgoai6Eb2vgM,6\r\n`,
    );
    expect(removeStaleQwenDist(venv)).toBe('removed-old');
  });

  it.each([
    ['files that match neither record', 'other = True\n', bothRecords],
    ['only the old record', NEW_FILE, { [OLD_RECORD]: OLD_FILE }],
    ['only the new record', OLD_FILE, { [HF_RECORD]: NEW_FILE }],
  ])('%s: deletes nothing', (_name, installed, records) => {
    const { venv, sp } = makeVenv(installed, records as Record<string, string>);
    const before = entries(sp);
    expect(removeStaleQwenDist(venv)).toBe('noop');
    expect(entries(sp)).toEqual(before);
  });

  it('no runtime: noop', () => {
    expect(removeStaleQwenDist(join(tmpdir(), 'qwen-dist-no-such-runtime'))).toBe('noop');
  });

  it.each([
    ['removed-old', NEW_FILE, HF_RECORD],
    ['removed-hf', OLD_FILE, OLD_RECORD],
  ])('%s with an rm that throws: hidden from pip, deleted on the next call', (result, installed, kept) => {
    const { venv, sp } = makeVenv(installed, bothRecords);
    const rm = () => {
      throw new Error('EPERM');
    };
    expect(removeStaleQwenDist(venv, undefined, { rm })).toBe(result);
    expect(entries(sp).filter((d) => d.endsWith('.dist-info'))).toEqual([kept]);
    expect(entries(sp).filter((d) => d.endsWith('.castwright-removed'))).toHaveLength(1);
    expect(removeStaleQwenDist(venv)).toBe('noop');
    expect(entries(sp)).toEqual(['qwen_tts', kept]);
  });

  it('a rename that throws: noop, nothing changed', () => {
    const { venv, sp } = makeVenv(NEW_FILE, bothRecords);
    const before = entries(sp);
    const rename = () => {
      throw new Error('EBUSY');
    };
    expect(removeStaleQwenDist(venv, undefined, { rename })).toBe('noop');
    expect(entries(sp)).toEqual(before);
  });

  it('a second call after a clean run: noop', () => {
    const { venv } = makeVenv(NEW_FILE, bothRecords);
    expect(removeStaleQwenDist(venv, undefined, { rename: renameSync })).toBe('removed-old');
    expect(removeStaleQwenDist(venv)).toBe('noop');
  });

  it('deletes a leftover renamed folder when only one record exists', () => {
    const { venv, sp } = makeVenv(NEW_FILE, { [HF_RECORD]: NEW_FILE });
    const leftover = join(sp, `${OLD_RECORD}.castwright-removed`);
    mkdirSync(leftover);
    writeFileSync(join(leftover, 'RECORD'), '');
    expect(removeStaleQwenDist(venv)).toBe('noop');
    expect(existsSync(leftover)).toBe(false);
  });

  it('a log that throws does not escape', () => {
    const { venv } = makeVenv(NEW_FILE, bothRecords);
    const log = () => {
      throw new Error('log');
    };
    expect(removeStaleQwenDist(venv, log)).toBe('removed-old');
  });
});

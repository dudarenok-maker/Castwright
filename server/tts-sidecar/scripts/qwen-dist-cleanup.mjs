/* #1228 — `qwen-tts` and `qwen-tts-hf` own the same `qwen_tts/` folder, so an
   in-app update leaves the old package's record next to the new one. A later
   `pip install qwen-tts==0.1.1` would then count as already satisfied while the
   files are the new package's. */

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { sitePackagesDir } from './install-ort.mjs';

const MODEL_FILE = 'qwen_tts/core/models/modeling_qwen3_tts.py';
const OLD_RECORD = /^qwen_tts-\d[^/\\]*\.dist-info$/;
const HF_RECORD = /^qwen_tts_hf-\d[^/\\]*\.dist-info$/;
const REMOVED_SUFFIX = '.castwright-removed';

/** When both `qwen_tts-*.dist-info` and `qwen_tts_hf-*.dist-info` exist, deletes the one whose RECORD does not
 *  match `qwen_tts/core/models/modeling_qwen3_tts.py`. Records only, never throws.
 *  RECORD holds the sha256 as unpadded base64url, not hex: Node's `digest('base64url')`. */
export function removeStaleQwenDist(venvDir, log = () => {}, { rm = rmSync, rename = renameSync } = {}) {
  const safeLog = (msg) => {
    try {
      log(msg);
    } catch {
      /* a caller's log must not defeat the never-throws guarantee */
    }
  };
  /* Once renamed, pip no longer reads the folder, so a failed delete waits for the next start. */
  const remove = (dir) => {
    try {
      rm(dir, { recursive: true, force: true });
    } catch (err) {
      safeLog(`[qwen-dist] could not delete ${dir.split(/[/\\]/).pop()}; retrying at the next start (${err?.code ?? 'error'}).`);
    }
  };
  try {
    const sp = sitePackagesDir(venvDir);
    if (!sp) return 'noop';
    const names = readdirSync(sp);
    for (const name of names.filter((n) => n.endsWith(REMOVED_SUFFIX))) remove(join(sp, name));

    const old = names.filter((n) => OLD_RECORD.test(n));
    const hf = names.filter((n) => HF_RECORD.test(n));
    if (old.length === 0 || hf.length === 0) return 'noop';

    const hash = createHash('sha256').update(readFileSync(join(sp, MODEL_FILE))).digest('base64url');
    const wanted = `${MODEL_FILE},sha256=${hash},`;
    const matches = (name) => {
      try {
        const lines = readFileSync(join(sp, name, 'RECORD'), 'utf8').split(/\r?\n/);
        return lines.some((line) => line.startsWith(wanted));
      } catch {
        return false;
      }
    };
    const oldMatches = old.some(matches);
    /* Both or neither: the files do not say which record is wrong. */
    if (oldMatches === hf.some(matches)) return 'noop';

    for (const name of oldMatches ? hf : old) {
      const hidden = join(sp, `${name}${REMOVED_SUFFIX}`);
      rename(join(sp, name), hidden);
      remove(hidden);
    }
    if (!oldMatches) {
      safeLog('[qwen-dist] removed the leftover qwen-tts package record.');
      return 'removed-old';
    }
    safeLog(
      '[qwen-dist] removed the qwen-tts-hf package record: the installed files are the old qwen-tts; ' +
        'if Qwen fails to load, use Repair on its card in the Model Manager.',
    );
    return 'removed-hf';
  } catch (err) {
    safeLog(`[qwen-dist] could not check the Qwen package records (${err?.code ?? 'error'}).`);
    return 'noop';
  }
}

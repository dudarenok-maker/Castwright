/* #4013 (plan 302) — `npm --prefix server run fonts:cover`.

     (no flag)          download the CJK cover fonts that are missing
     --best-effort      the same, but always exit 0 (install scripts), and print
                        nothing that stops a Pinokio script
     --verify-manifest  prove cjk-manifest.json against the real downloads
     --manifest <file>  read another manifest (tests) */

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
// @ts-expect-error — shared helper ships no .d.ts; see its own header (#2291).
import { isDirectlyInvoked } from '../../../scripts/lib/is-main-module.mjs';
import { downloadFont, ensureCoverFonts } from './font-install.js';
import {
  coverFontsDir,
  readCjkManifest,
  setFontSourcesForTest,
  type CjkManifest,
  type FontFile,
  type FontSources,
} from './fonts.js';

/* server/src/cover (or server/dist/cover) → server/.env, whatever the cwd. */
const ENV_FILE = resolve(dirname(fileURLToPath(import.meta.url)), '../../.env');

/** Downloads every entry from its primary URL into a temp dir, then loads and
    draws with the files. Never touches the cover-fonts directory. */
async function verifyManifest(manifest: CjkManifest): Promise<boolean> {
  const scratchDir = await mkdtemp(join(tmpdir(), 'cover-fonts-verify-'));
  let ok = true;
  try {
    const sources: FontSources = {};
    for (const entry of manifest.fonts) {
      const path = join(scratchDir, entry.file);
      try {
        await downloadFont(entry.url, path, entry);
        sources[entry.file as FontFile] = { path, sha256: entry.sha256 };
        console.log(`[cover-fonts] ${entry.file}: size and sha256 match`);
      } catch (err) {
        ok = false;
        console.error(`[cover-fonts] ${entry.file}: ${(err as Error).message} (${entry.url})`);
      }
    }
    if (!ok) return false;

    setFontSourcesForTest(sources);
    const { loadScriptFonts } = await import('./fonts.js');
    const { renderDesignedCover } = await import('./designed.js');
    for (const [script, language, title] of [
      ['cjk-sc', 'zh', '煤落委托书'],
      ['cjk-jp', 'ja', '石炭落ちの依頼'],
    ] as const) {
      await loadScriptFonts(script);
      await renderDesignedCover({
        title,
        author: null,
        series: null,
        seriesPosition: null,
        language,
        gradient: ['#000000', '#333333'],
      });
      console.log(`[cover-fonts] ${language} cover rendered`);
    }
    return true;
  } catch (err) {
    console.error('[cover-fonts] the downloaded fonts do not draw a cover', err);
    return false;
  } finally {
    setFontSourcesForTest({});
    await rm(scratchDir, { recursive: true, force: true });
  }
}

/** #6548 — Pinokio stops a script whose output matches `error:` or `errno `, and reads
    no exit code, so a best-effort run rewrites both in everything it prints. Done on the
    streams, not in the printing code, which the server's start shares. Returns the undo. */
function hideStopPatterns(): () => void {
  const undo = [process.stdout, process.stderr].map((stream) => {
    const write = stream.write;
    stream.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      const text = String(chunk)
        .replace(/(error):/gi, '$1 -')
        .replace(/(errno) /gi, '$1=');
      return (write as (...args: unknown[]) => boolean).call(stream, text, ...rest);
    }) as typeof stream.write;
    return () => {
      stream.write = write;
    };
  });
  return () => undo.forEach((restore) => restore());
}

/** Returns the exit code. */
export async function runFontInstallCli(argv: string[]): Promise<number> {
  const restore = argv.includes('--best-effort') ? hideStopPatterns() : undefined;
  try {
    return await run(argv);
  } finally {
    restore?.();
  }
}

async function run(argv: string[]): Promise<number> {
  const bestEffort = argv.includes('--best-effort');
  try {
    try {
      process.loadEnvFile(ENV_FILE);
    } catch {
      /* no server/.env: the shell environment and the defaults apply */
    }
    const at = argv.indexOf('--manifest');
    const manifest =
      at === -1
        ? await readCjkManifest()
        : (JSON.parse(await readFile(argv[at + 1], 'utf8')) as CjkManifest);

    if (argv.includes('--verify-manifest')) {
      return (await verifyManifest(manifest)) ? 0 : 1;
    }

    const dir = coverFontsDir();
    const { installed, skipped, failed } = await ensureCoverFonts({ dir, manifest });
    console.log(
      `[cover-fonts] ${dir}: ${installed.length} downloaded, ${skipped.length} already there, ` +
        `${failed.length} failed`,
    );
    if (failed.length === 0) return 0;
  } catch (err) {
    console.error('[cover-fonts] failed', err);
  }
  if (!bestEffort) return 1;
  console.warn(
    '[cover-fonts] WARNING: the Chinese and Japanese cover fonts are not all installed. ' +
      'The server tries again when it starts.',
  );
  return 0;
}

if (isDirectlyInvoked(import.meta.url)) {
  process.exitCode = await runFontInstallCli(process.argv.slice(2));
}

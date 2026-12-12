/* fs-1 — validation for an uploaded release zip before it's allowed to apply.

   A release zip is `castwright-vX.Y.Z/` with the repo tree under it.
   We refuse anything that doesn't look like our release (wrong top dir, missing
   required artefacts, unparseable version) and refuse a downgrade unless the
   caller explicitly forces it. The structural checks are a PURE function over
   the entry-name list so they're exhaustively unit-testable without a real zip;
   readUpgradeZip is the thin yauzl reader that feeds it. */

import yauzl from 'yauzl';

import { compareVersions } from '../app-version.js';
import { computeReqHash, overlayFileForProfile } from '../../tts-sidecar/scripts/venv-migration.mjs';

/** Files that MUST be present (relative to the top dir) for a zip to be a
    plausible release — a pre-built frontend + server bundle, the runtime
    entry, and the stable launcher. */
export const REQUIRED_ENTRIES = [
  'package.json',
  'server/dist/index.js',
  'dist/index.html',
  'scripts/start-app-prod.mjs',
  'launch.mjs',
];

const TOP_DIR_RE = /^castwright-v\d+\.\d+\.\d+$/;

export type ManifestCode = 'ok' | 'bad-structure' | 'missing-entry' | 'bad-version' | 'downgrade';

export interface ManifestResult {
  ok: boolean;
  code: ManifestCode;
  reason?: string;
  topDir?: string;
  candidateVersion?: string;
  isDowngrade?: boolean;
  /** Candidate equals the running version. Stage accepts it; /apply refuses it (plan 171: the running release is never removed). */
  isSameVersion?: boolean;
}

/** Pure structural + version validation over a zip's entry names. */
export function validateUpgradeManifest(input: {
  entryNames: string[];
  packageJsonVersion?: string | null;
  runningVersion: string;
  allowDowngrade?: boolean;
}): ManifestResult {
  const { entryNames, packageJsonVersion, runningVersion, allowDowngrade } = input;

  // Exactly one top-level directory, named castwright-vX.Y.Z.
  const topSegments = new Set(
    entryNames.map((n) => n.replace(/\\/g, '/').split('/')[0]).filter(Boolean),
  );
  if (topSegments.size !== 1) {
    return {
      ok: false,
      code: 'bad-structure',
      reason: `expected a single top-level directory, found ${topSegments.size}`,
    };
  }
  const topDir = [...topSegments][0];
  if (!TOP_DIR_RE.test(topDir)) {
    return {
      ok: false,
      code: 'bad-structure',
      reason: `top-level directory "${topDir}" is not castwright-vX.Y.Z`,
    };
  }

  // Required artefacts present under the top dir.
  const names = new Set(entryNames.map((n) => n.replace(/\\/g, '/')));
  for (const req of REQUIRED_ENTRIES) {
    if (!names.has(`${topDir}/${req}`)) {
      return { ok: false, code: 'missing-entry', reason: `required file missing: ${req}`, topDir };
    }
  }

  // Version must parse and be well-formed.
  const candidateVersion = (packageJsonVersion ?? '').trim();
  if (!/^\d+\.\d+\.\d+/.test(candidateVersion)) {
    return {
      ok: false,
      code: 'bad-version',
      reason: `package.json version "${candidateVersion}" is not semver`,
      topDir,
    };
  }

  const cmp = compareVersions(candidateVersion, runningVersion);
  const isDowngrade = cmp < 0;
  const isSameVersion = cmp === 0;
  if (isDowngrade && !allowDowngrade) {
    return {
      ok: false,
      code: 'downgrade',
      reason: `candidate v${candidateVersion} is older than the running v${runningVersion}`,
      topDir,
      candidateVersion,
      isDowngrade,
    };
  }

  return { ok: true, code: 'ok', topDir, candidateVersion, isDowngrade, isSameVersion };
}

export interface ZipReadResult {
  entryNames: string[];
  packageJsonText: string | null;
  /** Text of the resolved overlay (requirements/nvidia-cuda.txt), null if absent. */
  reqOverlayText: string | null;
  /** Text of the cpu overlay (requirements/cpu.txt), null if absent. */
  reqCpuText: string | null;
  /** Text of the amd overlay (requirements/amd-rocm.txt), null if absent. */
  reqAmdText: string | null;
  /** Text of the vendor-neutral base (requirements/base.txt), null if absent. */
  reqBaseText: string | null;
  /** Text of the speaker-QA pin file (requirements/speaker-qa.txt), null if absent. */
  reqSpeakerQaText: string | null;
  topDir: string | null;
}

function streamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on('data', (c) => chunks.push(c as Buffer));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

/** Read a zip's entry names + the bytes of the top-level package.json and the
    *resolved* sidecar requirements files — the nvidia-cuda overlay, its base, and
    speaker-qa.txt (used for the venv-reinstall hash; must stay in lockstep with
    resolveRequired's file set — see the reqHash comment on validateUpgradeZip). We
    hash the resolved set rather than the requirements.txt shim (which is just
    `-r requirements/nvidia-cuda.txt`), so an edit to a real pin in the
    overlay/base/speaker-qa re-triggers a pip install. yauzl streaming so a 30 MB
    bundle never lands fully in memory. */
export function readUpgradeZip(zipPath: string): Promise<ZipReadResult> {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (err, zip) => {
      if (err || !zip) return reject(err ?? new Error('failed to open zip'));
      const entryNames: string[] = [];
      let packageJsonText: string | null = null;
      let reqOverlayText: string | null = null;
      let reqCpuText: string | null = null;
      let reqAmdText: string | null = null;
      let reqBaseText: string | null = null;
      let reqSpeakerQaText: string | null = null;
      let topDir: string | null = null;

      const want = (name: string): 'pkg' | 'overlay' | 'cpu' | 'amd' | 'base' | 'speakerQa' | null => {
        if (name.endsWith('/package.json') && name.split('/').length === 2) return 'pkg';
        if (name.endsWith('/server/tts-sidecar/requirements/nvidia-cuda.txt')) return 'overlay';
        if (name.endsWith('/server/tts-sidecar/requirements/cpu.txt')) return 'cpu';
        if (name.endsWith('/server/tts-sidecar/requirements/amd-rocm.txt')) return 'amd';
        if (name.endsWith('/server/tts-sidecar/requirements/base.txt')) return 'base';
        if (name.endsWith('/server/tts-sidecar/requirements/speaker-qa.txt')) return 'speakerQa';
        return null;
      };

      zip.on('entry', (entry: yauzl.Entry) => {
        const name = entry.fileName.replace(/\\/g, '/');
        entryNames.push(name);
        if (topDir === null) topDir = name.split('/')[0] || null;
        const which = want(name);
        if (which && !/\/$/.test(name)) {
          zip.openReadStream(entry, (e, stream) => {
            if (e || !stream) return zip.readEntry();
            streamToBuffer(stream)
              .then((buf) => {
                const text = buf.toString('utf8');
                if (which === 'pkg') packageJsonText = text;
                else if (which === 'overlay') reqOverlayText = text;
                else if (which === 'cpu') reqCpuText = text;
                else if (which === 'amd') reqAmdText = text;
                else if (which === 'base') reqBaseText = text;
                else reqSpeakerQaText = text;
              })
              .catch(() => {})
              .finally(() => zip.readEntry());
          });
        } else {
          zip.readEntry();
        }
      });
      zip.on('end', () =>
        resolve({
          entryNames,
          packageJsonText,
          reqOverlayText,
          reqCpuText,
          reqAmdText,
          reqBaseText,
          reqSpeakerQaText,
          topDir,
        }),
      );
      zip.on('error', reject);
      zip.readEntry();
    });
  });
}

export interface ValidatedZip extends ManifestResult {
  reqHash: string | null;
}

/** Read + validate a staged zip. Returns the manifest verdict plus the resolved
    requirements hash (computeReqHash over the overlay, THEN base, THEN
    speaker-qa.txt text) so apply can decide whether a pip reinstall into the
    shared venv is needed. null when any resolved file is absent (a malformed
    release): matches the prior "don't gate on hash" behaviour rather than
    firing a pip install off a partial read.

    The overlay is chosen by `opts.profile` (the venv stamp's profile; default
    'nvidia') through overlayFileForProfile, so this hash is byte-identical to
    resolveRequired(sidecarDir, profile)'s for every profile — cpu and amd-rocm
    hash their own overlay file, nvidia/apple/unknown share nvidia-cuda.txt.

    This is a SEPARATE producer of the same hash resolveRequired computes
    (venv-migration.mjs) — the two must stay in lockstep over which files they hash
    and in what order, or a requirements-file addition that only updates one of them
    silently reopens #2534's failure mode on whichever install path uses the
    unstaled producer (#2588 pass 3: speaker-qa.txt joined resolveRequired's hash
    without joining this one). `zip-validate.test.ts` pins the two producers equal
    over identical file content **for the nvidia profile only** so a future drift
    on that profile fails loudly; the cpu/amd overlay choice is pinned separately. */
export async function validateUpgradeZip(
  zipPath: string,
  runningVersion: string,
  opts: { allowDowngrade?: boolean; profile?: string | null } = {},
): Promise<ValidatedZip> {
  const read = await readUpgradeZip(zipPath);
  let pkgVersion: string | null = null;
  if (read.packageJsonText) {
    try {
      pkgVersion = (JSON.parse(read.packageJsonText) as { version?: string }).version ?? null;
    } catch {
      pkgVersion = null;
    }
  }
  const manifest = validateUpgradeManifest({
    entryNames: read.entryNames,
    packageJsonVersion: pkgVersion,
    runningVersion,
    allowDowngrade: opts.allowDowngrade,
  });
  // Hash the resolved set in resolveRequired's order (overlay, base, speaker-qa) so
  // ctx.reqHash is byte-identical to the venv stamp's reqHash for the nvidia
  // profile (the only overlay this zip reader captures — see the doc comment
  // above). If any file is missing we can't reproduce that hash, so fall back
  // to null (= no hash gate).
  // The overlay is the one overlayFileForProfile picks for the venv's profile
  // (cpu / amd get their own file; nvidia, apple and unknown share nvidia-cuda.txt).
  const overlayText =
    overlayFileForProfile(opts.profile ?? 'nvidia') === 'cpu.txt'
      ? read.reqCpuText
      : overlayFileForProfile(opts.profile ?? 'nvidia') === 'amd-rocm.txt'
        ? read.reqAmdText
        : read.reqOverlayText;
  const reqHash =
    overlayText !== null && read.reqBaseText !== null && read.reqSpeakerQaText !== null
      ? computeReqHash([overlayText, read.reqBaseText, read.reqSpeakerQaText])
      : null;
  return { ...manifest, reqHash };
}

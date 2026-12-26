/* #5809 — load the install recipe (torch/ORT planners) from the CANDIDATE
   release rather than the running one, so the index URLs and constants come
   from the same release as the pins. The six functions are a cross-release API: an older
   release's apply.ts calls them, so assertPlansUnderstood refuses a plan it cannot act on. */

import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export interface CandidatePlanner {
  resolveInstallProfile: (args: {
    envOverride: string | null;
    stampProfile: string | null;
    platform: string;
    probe?: unknown;
  }) => string;
  planTorchPreinstall: (profile: string, platform: string) => { action: string; [k: string]: unknown };
  planOrtSwap: (profile: string, platform: string) => { action: string; steps?: string[][]; [k: string]: unknown };
  ortRepairSteps: (plan: unknown, failedStepIndex: number) => string[][];
  applyOrtMarkerDelete: (venvDir: string, plan: unknown) => void;
  applyOrtMarkerWrite: (venvDir: string, plan: unknown) => void;
}

export class CandidatePlannerError extends Error {}

const MODULES: ReadonlyArray<{ file: string; exports: readonly (keyof CandidatePlanner)[] }> = [
  { file: 'accelerator-profile.mjs', exports: ['resolveInstallProfile'] },
  { file: 'install-torch.mjs', exports: ['planTorchPreinstall'] },
  {
    file: 'install-ort.mjs',
    exports: ['planOrtSwap', 'ortRepairSteps', 'applyOrtMarkerDelete', 'applyOrtMarkerWrite'],
  },
];

/** The directories the planner modules import from, relative to the release root: their own
 *  scripts dir and the root `scripts/lib` helper they reach via `../../../scripts/lib/`.
 *  FROZEN ACROSS RELEASES: every older release that ships this loader copies exactly these dirs, so
 *  a planner may import only `node:` builtins and files under them — no npm packages, no other
 *  relative path, and no module-relative read or lazy `import()` at call time (the copy is deleted
 *  before any planner function runs). Widening this list does not help older loaders. */
const GRAPH_DIRS: readonly string[][] = [
  ['server', 'tts-sidecar', 'scripts'],
  ['scripts', 'lib'],
];

export async function loadCandidatePlanner(releaseDir: string): Promise<CandidatePlanner> {
  // Node's ESM cache is keyed by URL and a `?query` only busts the entry file, not the modules it
  // imports (the cu132 URL lives in cuda-packages.mjs, the ROCm ones in accelerator-profile.mjs). So load from a fresh per-call copy
  // of the whole import graph — new paths, nothing cached — and delete it once the modules are evaluated.
  const scratch = mkdtempSync(join(tmpdir(), 'cw-cand-'));
  try {
    for (const dir of GRAPH_DIRS) {
      const src = join(releaseDir, ...dir);
      if (existsSync(src)) cpSync(src, join(scratch, ...dir), { recursive: true });
    }
    const scriptsDir = join(scratch, ...GRAPH_DIRS[0]);
    const out: Record<string, unknown> = {};
    for (const { file, exports } of MODULES) {
      let mod: Record<string, unknown>;
      try {
        mod = await import(pathToFileURL(join(scriptsDir, file)).href);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        throw new CandidatePlannerError(`candidate ${file} could not be loaded: ${reason}`, { cause: err });
      }
      for (const name of exports) {
        if (typeof mod[name] !== 'function') {
          throw new CandidatePlannerError(`candidate ${file} does not export a function named ${name}`);
        }
        out[name] = mod[name];
      }
    }
    return out as unknown as CandidatePlanner;
  } finally {
    // Best-effort: a delete that fails (a pending Windows handle) must neither replace the load's
    // result nor mask a CandidatePlannerError; a leftover temp dir costs nothing.
    try {
      rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
    } catch (err) {
      console.warn(`[upgrade] could not remove candidate planner scratch copy: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

const REFUSED = 'candidate planner returned a plan this release does not understand';
const REFUSED_NO_TORCH_PINS =
  'candidate requirements overlay has no top-level torch/torchaudio pins this release can act on';

const REFUSED_UNREADABLE_OVERLAY = 'candidate requirements overlay could not be read';

/** The top-level `torch==` / `torchaudio==` lines of a profile overlay (a pin moved into an `-r`
 *  included file is not read here, nor by older releases). An unreadable file throws. */
export function readTorchPinSpecs(overlayFile: string): string[] {
  return readFileSync(overlayFile, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^(torch|torchaudio)==/.test(l));
}

/** An `install-index` plan pre-installs the overlay's torch pins from the plan's index; with no
 *  top-level pin to read, pip would take PyPI's build of torch. Refuse before any pip call. */
export function assertTorchPinsPresent(planner: CandidatePlanner, profile: string, platform: string, overlayFile: string): void {
  if (planner.planTorchPreinstall(profile, platform).action !== 'install-index') return;
  let specs: string[];
  try {
    specs = readTorchPinSpecs(overlayFile);
  } catch (err) {
    // The raw error names the absolute path: log it, refuse with a fixed sentence.
    console.warn(`[upgrade] could not read candidate requirements overlay ${overlayFile}: ${err instanceof Error ? err.message : String(err)}`);
    throw new CandidatePlannerError(REFUSED_UNREADABLE_OVERLAY, { cause: err });
  }
  if (specs.length === 0) throw new CandidatePlannerError(REFUSED_NO_TORCH_PINS);
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const isStringList = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === 'string');

/** Refuse a torch/ORT plan whose action or fields the RUNNING release's apply.ts cannot act on
 *  (a renamed or new action would otherwise read as "nothing to do" and the upgrade would finish
 *  on CPU torch / plain onnxruntime). Evaluates both plans for `profile` so the refusal lands at
 *  the load-planner step, before any pip call. The sentence is fixed on purpose: it is surfaced as-is. */
export function assertPlansUnderstood(planner: CandidatePlanner, profile: string, platform: string): void {
  const torch: unknown = planner.planTorchPreinstall(profile, platform);
  const torchOk =
    isRecord(torch) &&
    (torch.action === 'skip' ||
      (torch.action === 'install' && isStringList(torch.wheels) && torch.wheels.length > 0) ||
      (torch.action === 'install-index' && typeof torch.url === 'string' && torch.url !== ''));
  const ort: unknown = planner.planOrtSwap(profile, platform);
  const ortOk =
    isRecord(ort) &&
    (ort.action === 'skip' ||
      (ort.action === 'swap' && Array.isArray(ort.steps) && ort.steps.length > 0 && ort.steps.every(isStringList)));
  if (!torchOk || !ortOk) throw new CandidatePlannerError(REFUSED);
}

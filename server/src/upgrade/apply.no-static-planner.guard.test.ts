/* #5809 step 3 — guard: apply.ts must not statically import the install
   planners (accelerator-profile / install-torch / install-ort .mjs). They are
   loaded from the CANDIDATE release by loadPlanner; a static import resolves
   against the RUNNING release's tree and silently reintroduces the bug.

   ONE DELIBERATE EXCEPTION (#6170): apply.ts takes the CPU fallback from
   tts/ort-restore.ts, which imports the running release's install-ort.mjs.
   The fallback names plain `onnxruntime` only and carries no version or index
   URL from a release, so the running copy cannot mismatch the candidate.

   WHAT IT CANNOT SEE: a re-export through another module (e.g. a helper that
   imports the planner and apply.ts imports the helper), a dynamic import()
   of the running tree, or an import in a file other than apply.ts. */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const FORBIDDEN = /tts-sidecar\/scripts\/(accelerator-profile|install-torch|install-ort)\.mjs/;

export function staticPlannerImports(src: string): string[] {
  return src
    .split('\n')
    .filter((l) => /^\s*(import\b|\}\s*from\b|export\b.*\bfrom\b)/.test(l) || /\bfrom\s+['"]/.test(l))
    .filter((l) => FORBIDDEN.test(l));
}

describe('apply.ts has no static planner imports', () => {
  it('names none of the three planner modules in an import line', () => {
    const src = readFileSync(join(here, 'apply.ts'), 'utf8');
    expect(staticPlannerImports(src)).toEqual([]);
  });

  it('the detector can fail: it flags both quote styles', () => {
    expect(staticPlannerImports(`import { x } from '../../tts-sidecar/scripts/install-torch.mjs';`)).toHaveLength(1);
    expect(staticPlannerImports(`import { x } from "../../tts-sidecar/scripts/install-ort.mjs";`)).toHaveLength(1);
    expect(staticPlannerImports(`import { x } from '../../tts-sidecar/scripts/venv-migration.mjs';`)).toHaveLength(0);
  });
});

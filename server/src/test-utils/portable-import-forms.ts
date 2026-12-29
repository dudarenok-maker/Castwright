/* #6462 — runs an import suite once per source form of `importPortableBundle`:
   the bundle as a Buffer, and as a file on disk. It does not load the importer
   itself (some suites set the workspace first), so a suite hands its own in. */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { beforeAll, beforeEach, describe } from 'vitest';
import type {
  ImportPortableBundleOptions,
  ImportPortableBundleResult,
} from '../import/scan-import-folder.js';

type Import = (
  source: Buffer | { path: string },
  opts?: ImportPortableBundleOptions,
) => Promise<ImportPortableBundleResult>;

const SOURCE_FORMS = ['Buffer', 'path'] as const;
let form: (typeof SOURCE_FORMS)[number] = 'Buffer';

/** `describe`, once per source form. */
export function describeForms(name: string, body: () => void): void {
  describe.each(SOURCE_FORMS)(`${name} [%s source]`, (current) => {
    /* The first form's books would collide with the second's. Only ever a
       test workspace under the temp folder. */
    beforeAll(() => {
      const workspace = resolve(process.env.WORKSPACE_DIR ?? '');
      if (!workspace.startsWith(resolve(tmpdir()) + sep)) return;
      rmSync(join(workspace, 'books'), {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    });
    beforeEach(() => {
      form = current;
    });
    body();
  });
}

/** `importBundle`, fed in the current suite's source form. A path import's file
    is deleted as soon as the import settles. */
export function inCurrentForm(importBundle: Import) {
  return (bytes: Buffer, opts?: ImportPortableBundleOptions) => {
    if (form === 'Buffer') return importBundle(bytes, opts);
    const dir = mkdtempSync(join(tmpdir(), 'portable-source-'));
    const path = join(dir, 'bundle.zip');
    writeFileSync(path, bytes);
    return importBundle({ path }, opts).finally(() =>
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
    );
  };
}

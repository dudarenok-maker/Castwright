/* #6133 — test-setup.ts points every server test file at a workspace of its own,
   so no suite reads or writes the developer's (or the CI job's) books folder.
   This fails if that redirect is lost. */

import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BOOKS_ROOT } from './workspace/paths.js';

describe('server test workspace', () => {
  it('resolves BOOKS_ROOT inside the temp dir test-setup.ts made', () => {
    expect(BOOKS_ROOT.startsWith(join(resolve(tmpdir()), 'audiobook-workspace-'))).toBe(true);
  });
});

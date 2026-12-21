// Guards against two sax copies in one server process. mobi-library-patch.ts judges
// TOC chunks with the SAME strict parser @lingo-reader/shared (the MOBI library) uses;
// if the server's direct sax drifts to another major, the patch's oracle diverges from
// the library's (sax 2 strict rejects duplicate attributes, a non-leading XML
// declaration and a nameless PI that 1.x accepts; only a duplicate attribute loses
// TOC titles, the other two are repaired by mobi-library-patch.ts) (#6100).

import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const sharedEntry = require.resolve('@lingo-reader/shared');
const fromShared = createRequire(sharedEntry);

describe('sax single copy (#6100)', () => {
  it('the patch and @lingo-reader/shared resolve the same sax path and version', () => {
    const a = require.resolve('sax/package.json');
    const b = fromShared.resolve('sax/package.json');
    expect(b).toBe(a);
    expect(fromShared('sax/package.json').version).toBe(require('sax/package.json').version);
  });
});

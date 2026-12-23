// The address the install guides give after `npm run start:prod` (#433). The
// launcher serves HTTPS only when a certificate exists, and no install step puts
// `mkcert` on the machine, so plain HTTP is what the documented steps end on.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveLaunchTarget } from '../start-app-prod.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const url = (certsPresent) => {
  const { protocol, port } = resolveLaunchTarget({}, certsPresent);
  return `\`${protocol}://localhost:${port}\``;
};

for (const doc of ['INSTALL.md', 'docs/wiki/Installing-Castwright.md']) {
  for (const os of ['Windows', 'macOS', 'Linux']) {
    test(`${doc}: the ${os} steps give the address the launcher serves`, () => {
      const text = readFileSync(join(ROOT, doc), 'utf8');
      const section = text.split(/^## /m).find((s) => s.startsWith(`Install \u2014 ${os}`));
      assert.ok(section, `no "Install - ${os}" section`);
      const address = section.split(/\r?\n/).filter((l) => l.includes('://localhost'));
      assert.equal(address.length, 1);
      assert.ok(address[0].startsWith(`Open ${url(false)} in your browser.`), address[0]);
      assert.match(address[0], /If you have `mkcert` installed/);
      assert.ok(address[0].includes(url(true)), address[0]);
    });
  }
}

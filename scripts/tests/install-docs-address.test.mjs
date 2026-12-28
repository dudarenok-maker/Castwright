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

test('INSTALL.md: a missing LAN cert is described as a fallback, not a failed start', () => {
  const text = readFileSync(join(ROOT, 'INSTALL.md'), 'utf8');
  const line = text.split(/\r?\n/).find((l) => l.includes('is the **pairing token**'));
  assert.ok(line, 'no pairing token sentence');
  assert.doesNotMatch(line, /won\u0027t start/);
  assert.match(line, /still starts.*plain HTTP.*this computer only/);
});

test('INSTALL.md: the LAN_HTTPS setting gives loopback as the default fallback only', () => {
  const text = readFileSync(join(ROOT, 'INSTALL.md'), 'utf8').replace(/\s+/g, ' ');
  const sentence = text.split('. ').find((s) => s.includes('Without a cert the server still starts'));
  assert.ok(sentence, 'no cert-less fallback sentence');
  assert.match(sentence, /by default.*loopback/);
});

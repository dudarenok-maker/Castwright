import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';

// pinokio.js sits at the repo root and MUST be genuine CommonJS: Pinokio's
// own kernel loads app scripts via a plain synchronous `require(filepath)`
// (pinokiocomputer/pinokiod kernel/loader.js `requireJS`) — it cannot load an
// ES module. This test uses require(), via createRequire, to reproduce
// Pinokio's actual loading mechanism rather than dynamic import() (which
// would mask a "genuine ESM under require()" regression). See
// docs/features/archive/218-pinokio-installer.md.
const require = createRequire(import.meta.url);

test('pinokio.js require()s cleanly and matches Pinokio\'s expected shape', () => {
  delete require.cache[require.resolve('../../pinokio.js')];
  const config = require('../../pinokio.js');
  assert.equal(typeof config, 'object');
  assert.equal(config.title, 'Castwright');
  assert.equal(typeof config.menu, 'function');
});

test('pinokio.js menu() delegates to buildMenu with derived state', async () => {
  delete require.cache[require.resolve('../../pinokio.js')];
  const config = require('../../pinokio.js');
  const info = {
    exists: () => true,
    running: () => false,
    local: () => null,
  };
  const items = await config.menu({}, info);
  assert.deepEqual(
    items.map((i) => i.text),
    ['Start', 'Update', 'Reset'],
  );
});

for (const [script, text] of [
  ['pinokio-scripts/update.js', 'Updating…'],
  ['pinokio-scripts/install.js', 'Installing…'],
  ['pinokio-scripts/reset.js', 'Resetting…'],
]) {
  test(`pinokio.js menu() shows ${text} while ${script} runs`, async () => {
    delete require.cache[require.resolve('../../pinokio.js')];
    const config = require('../../pinokio.js');
    const info = {
      exists: () => true,
      running: (path) => path === script,
      local: () => null,
    };
    const items = await config.menu({}, info);
    assert.deepEqual(
      items.map((i) => i.text),
      [text],
    );
  });
}

// Where a failed Install can leave the folder. reset.js keeps server/.env, so a Reset
// that leaves node_modules behind reads as installed and the menu has no Install.
for (const [state, present] of [
  ['a failed fresh Install', []],
  ['a Reset that removed node_modules', ['server/.env']],
  ['a Reset that left node_modules', ['node_modules', 'server/.env']],
]) {
  test(`the Install lock line names a button the menu shows after ${state}`, async () => {
    const { runNpmCi } = require('../../pinokio-scripts/lib/npm-ci-retry.js');
    let line = '';
    await runNpmCi({
      retryAction: 'Install',
      attempts: 1,
      spawn: () => {
        const child = new EventEmitter();
        child.stderr = new EventEmitter();
        setImmediate(() => {
          child.stderr.emit('data', Buffer.from('npm error code EBUSY\n'));
          child.emit('close', 1);
        });
        return child;
      },
      write: () => {},
      log: (text) => {
        line = text;
      },
    });
    const named = ['Install', 'Reset'].filter((name) => new RegExp(`\\b${name}\\b`).test(line));

    delete require.cache[require.resolve('../../pinokio.js')];
    const config = require('../../pinokio.js');
    const items = await config.menu(
      {},
      { exists: (path) => present.includes(path), running: () => false, local: () => null },
    );
    const buttons = items.map((i) => i.text);
    assert.ok(
      named.some((name) => buttons.includes(name)),
      `"${line}" names ${named.join(', ')}; the menu shows ${buttons.join(', ')}`,
    );
  });
}

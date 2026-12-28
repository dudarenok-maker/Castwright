import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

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

// The pre-marker migration writes into the folder pinokio.js sits in, so these cases run
// a copy in a temp folder, never the repo root.
const MARKER = '.castwright-installed';
const STARTED = '.castwright-install-started';
const BUILT = ['node_modules', 'server/.env', 'dist'];

function scratchApp(t, present) {
  const dir = mkdtempSync(join(tmpdir(), 'cw-pinokio-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  mkdirSync(join(dir, 'pinokio-scripts', 'lib'), { recursive: true });
  for (const file of ['pinokio.js', 'pinokio-scripts/lib/menu.js']) {
    copyFileSync(new URL(`../../${file}`, import.meta.url), join(dir, file));
  }
  for (const path of present) {
    if (path === 'node_modules' || path === 'dist') mkdirSync(join(dir, path));
    else {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), 'x');
    }
  }
  const config = require(join(dir, 'pinokio.js'));
  const menu = async (runningScript) => {
    const items = await config.menu(
      {},
      {
        exists: (path) => existsSync(join(dir, path)),
        running: (path) => path === runningScript,
        local: () => null,
      },
    );
    return items.map((i) => i.text);
  };
  return { menu, marked: () => existsSync(join(dir, MARKER)) };
}

const INSTALLED_MENU = ['Start', 'Update', 'Reset'];

for (const [state, present, texts, marked] of [
  ['a fresh folder', [], ['Install'], false],
  ['a finished Install', [...BUILT, MARKER, STARTED], INSTALLED_MENU, true],
  ['a Reset interrupted after npm ci', ['node_modules', 'server/.env', STARTED], ['Install'], false],
  ['an Install stopped after the build', [...BUILT, STARTED], ['Install'], false],
  ['a marked folder with no dist/', ['node_modules', 'server/.env', MARKER], ['Install'], true],
]) {
  test(`pinokio.js menu() reads ${state} correctly`, async (t) => {
    const app = scratchApp(t, present);
    assert.deepEqual(await app.menu(), texts);
    assert.equal(app.marked(), marked);
  });
}

test('pinokio.js menu() treats a pre-marker install as installed and writes the marker', async (t) => {
  const app = scratchApp(t, BUILT);
  assert.deepEqual(await app.menu(), INSTALLED_MENU);
  assert.equal(app.marked(), true);
  assert.deepEqual(await app.menu(), INSTALLED_MENU);
});

for (const [script, text] of [
  ['pinokio-scripts/install.js', 'Installing…'],
  ['pinokio-scripts/update.js', 'Updating…'],
  ['pinokio-scripts/reset.js', 'Resetting…'],
]) {
  test(`pinokio.js menu() writes no marker while ${script} runs`, async (t) => {
    const app = scratchApp(t, BUILT);
    assert.deepEqual(await app.menu(script), [text]);
    assert.equal(app.marked(), false);
  });
}

test('pinokio.js menu() still shows the installed menu when the marker cannot be written', async (t) => {
  const app = scratchApp(t, BUILT);
  t.mock.method(require('node:fs'), 'writeFileSync', () => {
    throw new Error('EPERM');
  });
  assert.deepEqual(await app.menu(), INSTALLED_MENU);
  assert.equal(app.marked(), false);
});

// Where a failed Install can leave the folder. reset.js keeps server/.env, so a Reset
// that leaves node_modules behind must still show Install: there is no dist/ and no marker.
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

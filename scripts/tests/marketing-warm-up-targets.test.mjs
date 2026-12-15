// Marketing capture warm-up (e2e/marketing/warm-up-targets.ts): one visit per
// view, whatever query string the scene's hash carries.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { warmUpTargets } from '../../e2e/marketing/warm-up-targets.ts';

const BASE = 'http://127.0.0.1:5175';

test('scenes of one view that differ only by hash query share one visit', () => {
  const urls = warmUpTargets(
    [
      { id: 'a', hash: '#/books/b1/cast?profile=wren' },
      { id: 'b', hash: '#/books/b2/cast?profile=insp-cray' },
      { id: 'c', hash: '#/books/b1/cast' },
      { id: 'd', hash: '#/books/b1/manuscript?chapter=3' },
      { id: 'e', hash: '#/books/b1/manuscript' },
    ],
    BASE,
  );
  assert.deepEqual(urls, [
    `${BASE}/#/books/b1/cast?profile=wren`,
    `${BASE}/#/books/b1/manuscript?chapter=3`,
  ]);
});

test('different views and the library each get their own visit', () => {
  const urls = warmUpTargets(
    [
      { id: 'lib', hash: '#/' },
      { id: 'v', hash: '#/voices' },
      { id: 'c', hash: '#/books/b1/cast' },
    ],
    BASE,
  );
  assert.equal(urls.length, 3);
});

test('the scene search string is carried on the visit URL', () => {
  const urls = warmUpTargets([{ id: 'w', hash: '#/', search: '?demoWhatsNew=1' }], BASE);
  assert.deepEqual(urls, [`${BASE}/?demoWhatsNew=1#/`]);
});

test('onlyScene limits the visit list to that scene', () => {
  const urls = warmUpTargets(
    [
      { id: 'a', hash: '#/voices' },
      { id: 'b', hash: '#/account' },
    ],
    BASE,
    'b',
  );
  assert.deepEqual(urls, [`${BASE}/#/account`]);
});

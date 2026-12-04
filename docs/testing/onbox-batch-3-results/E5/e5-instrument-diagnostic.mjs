// Instrument diagnostic for E5. Does NOT touch the two controls under test.
// Question: can CDP Input.dispatchTouchEvent set CSS :active while a touch is held, on ANY element?
// Pages: a static page with one button (no app), and the wizard "Review ›" control chip.
// Last variant uses a different primitive (Input.synthesizeTapGesture) to show whether another
// touch path could serve as an instrument in a later retest.
//
// Usage: node e5-instrument-diagnostic.mjs <worktreeRoot> <baseUrl> <outDir>
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const [worktree, baseUrl, outDir] = process.argv.slice(2);
if (!worktree || !baseUrl || !outDir) throw new Error('usage: <worktreeRoot> <baseUrl> <outDir>');
const require = createRequire(resolve(worktree, 'package.json'));
const { chromium, devices } = require('@playwright/test');
mkdirSync(outDir, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const STATIC = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<style>button{width:240px;height:120px;margin:40px;color:rgb(0,0,0)}button:active{color:rgb(255,0,0)}</style>
<button id="b">press</button>`;

const PAGES = [
  { key: 'static', selector: '#b',
    open: async (page) => page.setContent(STATIC) },
  { key: 'review-chip', selector: '[data-testid^="setup-summary-row-"] span.group-active\\:text-magenta',
    open: async (page) => page.goto(`${baseUrl}/#/setup`, { waitUntil: 'domcontentloaded', timeout: 90000 }) },
];

const point = (x, y, extra) => [{ x, y, ...extra }];
const VARIANTS = [
  { key: 'plain-hold-2000ms', hold: 2000 },
  { key: 'id-radius-force', hold: 1000, tp: { id: 1, radiusX: 12, radiusY: 12, force: 1 } },
  { key: 'with-touchmove-1px', hold: 1000, move: true },
  { key: 'page-touchstart-listener', hold: 1000, listener: true },
  { key: 'flag-touch-events-enabled', hold: 1000, args: ['--touch-events=enabled'] },
  { key: 'other-primitive-synthesizeTapGesture', hold: 1000, synth: true },
];

const results = [];
for (const mode of ['headless-shell', 'new-headless']) {
  for (const v of VARIANTS) {
    const browser = await chromium.launch({
      headless: true, args: v.args ?? [], ...(mode === 'new-headless' ? { channel: 'chromium' } : {}),
    });
    try {
      for (const p of PAGES) {
        const context = await browser.newContext({ ...devices['Pixel 7'], hasTouch: true });
        const page = await context.newPage();
        const r = { mode, variant: v.key, page: p.key };
        try {
          await p.open(page);
          const el = page.locator(p.selector).first();
          await el.waitFor({ state: 'visible', timeout: 60000 });
          await sleep(1000);
          const box = await el.boundingBox();
          const x = Math.round(box.x + box.width / 2);
          const y = Math.round(box.y + box.height / 2);
          const h = await el.elementHandle();
          if (v.listener) await page.evaluate(() => document.addEventListener('touchstart', () => {}, { passive: true }));
          await page.evaluate(() => {
            window.__ev = [];
            for (const t of ['pointerdown', 'touchstart', 'pointercancel', 'touchend', 'contextmenu', 'mousedown', 'click']) {
              document.addEventListener(t, () => window.__ev.push([t, Math.round(performance.now())]), true);
            }
          });
          const read = () => h.evaluate((e) => ({ color: getComputedStyle(e).color, active: e.matches(':active') }));
          r.idle = await read();
          const cdp = await context.newCDPSession(page);
          const samples = [];
          let gesture;
          const started = Date.now();
          if (v.synth) {
            gesture = cdp.send('Input.synthesizeTapGesture', { x, y, duration: v.hold, gestureSourceType: 'touch' });
          } else {
            await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: point(x, y, v.tp) });
          }
          let moved = false;
          for (const at of [150, 500, 900, v.hold - 100].filter((a, i, l) => a < v.hold && l.indexOf(a) === i).sort((a, b) => a - b)) {
            await sleep(Math.max(0, at - (Date.now() - started)));
            if (v.move && !moved) {
              await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: point(x + 1, y, v.tp) });
              moved = true;
            }
            samples.push({ atMs: Date.now() - started, ...(await read()) });
          }
          r.midPress = samples;
          if (v.synth) await gesture;
          else {
            await sleep(Math.max(0, v.hold - (Date.now() - started)));
            await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
          }
          await sleep(300);
          r.events = await page.evaluate(() => window.__ev);
          r.activeMidPress = samples.some((s) => s.active);
          r.colourChangedMidPress = samples.some((s) => s.color !== r.idle.color);
        } catch (e) {
          r.error = String(e.message ?? e).split('\n')[0];
        }
        results.push(r);
        console.log(`${mode.padEnd(14)} ${v.key.padEnd(38)} ${p.key.padEnd(12)} ` + (r.error ? `ERROR ${r.error}` :
          `idle=${r.idle.color} mid=${r.midPress.map((s) => `${s.atMs}ms:${s.active ? 'A' : '-'}:${s.color}`).join(' | ')} changed=${r.colourChangedMidPress}`));
        await context.close();
      }
    } finally {
      await browser.close();
    }
  }
}
writeFileSync(join(outDir, 'instrument-diagnostic.json'), JSON.stringify({ at: new Date().toISOString(), results }, null, 2));

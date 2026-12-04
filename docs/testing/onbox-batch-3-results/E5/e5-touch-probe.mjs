// E5 (fe-39) touch press-feedback probe. Standalone Playwright: own chromium launch,
// Pixel 7 profile with hasTouch, CDP Input.dispatchTouchEvent only (no mouse input).
//
// Usage: node e5-touch-probe.mjs <worktreeRoot> <baseUrl> <outDir> <mode> [reps]
//   mode: headless-shell | new-headless | headed
//
// Order inside ONE browser instance: positive control (wizard "Review ›" chip), then
// the Continue-listening play badge, then the "Add book" tile.
// GATE: if any control rep shows no mid-press style change, the instrument is invalid and
// the two controls under test are SKIPPED (no touch result is taken for them).
// The cssCompileCheck block at the end forces :active over CDP (no touch involved). It only
// shows whether the compiled CSS variant restyles; it is NOT a result for any control.
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const [worktree, baseUrl, outDir, mode = 'headless-shell', repsArg = '3'] = process.argv.slice(2);
if (!worktree || !baseUrl || !outDir) throw new Error('usage: <worktreeRoot> <baseUrl> <outDir> <mode> [reps]');
const require = createRequire(resolve(worktree, 'package.json'));
const { chromium, devices } = require('@playwright/test');
const REPS = Number(repsArg);
mkdirSync(outDir, { recursive: true });

const SEED = [
  { bookId: 'sb', title: 'Solway Bay', chapterId: 3, currentSec: 240, remainingSec: 4200,
    completionPct: 0.22, updatedAt: '2026-06-13T10:00:00Z' },
];

const TARGETS = [
  { key: 'control-review-chip', label: 'Wizard "Review ›" chip (positive control)', route: '#/setup',
    group: '[data-testid^="setup-summary-row-"]', target: 'span.group-active\\:text-magenta' },
  { key: 'continue-play-badge', label: 'Continue-listening play badge', route: '#/',
    group: 'button[aria-label="Continue listening to Solway Bay"]', target: 'span.group-active\\:bg-white\\/35' },
  { key: 'add-book-tile', label: '"Add book" tile', route: '#/',
    group: 'button[data-tour-id="new-book-btn"]', target: 'span.group-active\\:bg-peach' },
];

const PROPS = ['color', 'backgroundColor', 'borderTopColor', 'opacity', 'transform', 'boxShadow'];
const GROUP_PROPS = ['color', 'backgroundColor', 'borderTopColor', 'opacity', 'transform', 'boxShadow'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const launchOpts = mode === 'headed' ? { headless: false }
  : mode === 'new-headless' ? { channel: 'chromium', headless: true }
  : { headless: true };

const browser = await chromium.launch(launchOpts);
const out = { mode, baseUrl, startedAt: new Date().toISOString(), browserVersion: browser.version(),
  launchOpts, playwright: require('@playwright/test/package.json').version, reps: REPS, results: [] };
console.log(`mode=${mode} chromium=${out.browserVersion} playwright=${out.playwright}`);

try {
  for (const t of TARGETS) {
    if (t.key !== 'control-review-chip') {
      const control = out.results.filter((r) => r.key === 'control-review-chip');
      out.instrumentValid = control.length === REPS && control.every((r) =>
        !r.error && ((r.changedAt150?.length ?? 0) > 0 || (r.changedAt500?.length ?? 0) > 0));
      if (!out.instrumentValid) {
        out.results.push({ key: t.key, label: t.label, skipped: 'instrument invalid: positive control showed no mid-press change' });
        console.log(`\n[${t.key}] SKIPPED - instrument invalid (positive control showed no mid-press change)`);
        continue;
      }
    }
    for (let rep = 1; rep <= REPS; rep++) {
      const context = await browser.newContext({ ...devices['Pixel 7'], hasTouch: true });
      await context.addInitScript((seed) => { window.__SEED_CONTINUE__ = seed; }, SEED);
      const page = await context.newPage();
      const pageErrors = [];
      page.on('pageerror', (e) => pageErrors.push(String(e)));
      const r = { key: t.key, label: t.label, rep };
      try {
        await page.goto(`${baseUrl}/${t.route}`, { waitUntil: 'domcontentloaded', timeout: 90000 });
        const group = page.locator(t.group).first();
        const target = group.locator(t.target).first();
        await target.waitFor({ state: 'visible', timeout: 60000 });
        await target.scrollIntoViewIfNeeded();
        await sleep(1500); // let entry animations / late layout settle
        const box = await target.boundingBox();
        const x = Math.round(box.x + box.width / 2);
        const y = Math.round(box.y + box.height / 2);
        const gh = await group.elementHandle();
        const th = await target.elementHandle();

        r.env = await page.evaluate(() => ({
          url: location.href, innerWidth, innerHeight, maxTouchPoints: navigator.maxTouchPoints,
          hoverHover: matchMedia('(hover: hover)').matches,
          pointerCoarse: matchMedia('(pointer: coarse)').matches,
          userAgent: navigator.userAgent,
        }));
        r.hit = await page.evaluate(([g, px, py]) => {
          const el = document.elementFromPoint(px, py);
          return { insideGroup: !!el && g.contains(el), hitTag: el?.tagName,
            hitClass: String(el?.getAttribute('class') ?? '').slice(0, 120) };
        }, [gh, x, y]);
        r.point = { x, y, box };
        r.targetClass = await th.evaluate((e) => e.getAttribute('class'));

        // In-page recorder: event log + per-frame timeline, both relative to touchstart.
        await page.evaluate(([g, el]) => {
          const log = (window.__e5 = { t0: null, events: [], frames: [], stop: false });
          const snap = () => ({
            groupActive: g.matches(':active'), targetActive: el.matches(':active'),
            activeCount: document.querySelectorAll(':active').length,
            color: getComputedStyle(el).color, bg: getComputedStyle(el).backgroundColor,
          });
          for (const type of ['pointerdown', 'pointerup', 'pointercancel', 'touchstart', 'touchmove',
            'touchend', 'touchcancel', 'contextmenu', 'mouseover', 'mousedown', 'mouseup', 'click']) {
            document.addEventListener(type, (e) => {
              if (type === 'touchstart') log.t0 = performance.now();
              log.events.push({ type, ms: log.t0 === null ? null : Math.round(performance.now() - log.t0),
                pointerType: e.pointerType, defaultPrevented: e.defaultPrevented, ...snap() });
            }, { capture: true, passive: true });
          }
          const tick = () => {
            if (log.t0 !== null && el.isConnected) {
              log.frames.push({ ms: Math.round(performance.now() - log.t0), ...snap() });
            }
            if (!log.stop && log.frames.length < 400) requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        }, [gh, th]);

        const sample = () => page.evaluate(([g, el, props, gprops]) => {
          const pick = (node, list) => Object.fromEntries(list.map((p) => [p, getComputedStyle(node)[p]]));
          return {
            msSinceTouchstart: window.__e5.t0 === null ? null : Math.round(performance.now() - window.__e5.t0),
            target: pick(el, props), group: pick(g, gprops),
            targetActive: el.matches(':active'), groupActive: g.matches(':active'),
            targetHover: el.matches(':hover'), groupHover: g.matches(':hover'),
            activeCount: document.querySelectorAll(':active').length, hash: location.hash,
          };
        }, [gh, th, PROPS, GROUP_PROPS]);

        r.hashBefore = await page.evaluate(() => location.hash);
        r.idle = await sample();
        if (rep === 1) await page.screenshot({ path: join(outDir, `${mode}-${t.key}-1-idle.png`) });

        const cdp = await context.newCDPSession(page);
        const started = Date.now();
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
        await sleep(Math.max(0, 150 - (Date.now() - started)));
        r.at150 = await sample();
        await sleep(Math.max(0, 500 - (Date.now() - started)));
        r.at500 = await sample();
        if (rep === 1) await page.screenshot({ path: join(outDir, `${mode}-${t.key}-2-mid-press.png`) });
        r.heldMs = Date.now() - started;
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await sleep(800);
        const rec = await page.evaluate(() => { window.__e5.stop = true; return window.__e5; });
        r.events = rec.events;
        // Compress the frame timeline to the points where anything changed.
        let prev = '';
        r.frameChanges = rec.frames.filter((f) => {
          const k = JSON.stringify({ ...f, ms: 0 });
          if (k === prev) return false;
          prev = k; return true;
        });
        r.frameCount = rec.frames.length;
        r.afterHoldRelease = await page.evaluate(() => ({ hash: location.hash }));
        r.afterHoldRelease.targetStillVisible = await target.isVisible().catch(() => false);
        if (rep === 1) await page.screenshot({ path: join(outDir, `${mode}-${t.key}-3-after-release.png`) });

        // Navigation check with an ordinary short tap on a fresh load.
        await page.goto('about:blank');
        await page.goto(`${baseUrl}/${t.route}`, { waitUntil: 'domcontentloaded', timeout: 90000 });
        await target.waitFor({ state: 'visible', timeout: 60000 });
        await target.scrollIntoViewIfNeeded();
        await sleep(1500);
        const b2 = await target.boundingBox();
        const before = await page.evaluate(() => location.hash);
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart',
          touchPoints: [{ x: Math.round(b2.x + b2.width / 2), y: Math.round(b2.y + b2.height / 2) }] });
        await sleep(80);
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await sleep(1500);
        r.shortTap = { hashBefore: before, hashAfter: await page.evaluate(() => location.hash),
          targetStillVisible: await target.isVisible().catch(() => false) };
        if (rep === 1) await page.screenshot({ path: join(outDir, `${mode}-${t.key}-4-after-short-tap.png`) });

      } catch (e) {
        r.error = String(e.stack ?? e);
      }
      r.pageErrors = pageErrors;
      out.results.push(r);
      const diff = (a, b) => (a && b ? PROPS.filter((p) => a.target[p] !== b.target[p]) : null);
      r.changedAt150 = diff(r.idle, r.at150);
      r.changedAt500 = diff(r.idle, r.at500);
      console.log(`\n[${t.key} #${rep}] ${r.error ? 'ERROR ' + r.error.split('\n')[0] : ''}`);
      if (!r.error) {
        console.log(`  hit.insideGroup=${r.hit.insideGroup} point=(${r.point.x},${r.point.y}) hover:hover=${r.env.hoverHover}`);
        for (const [n, s] of [['idle', r.idle], ['150', r.at150], ['500', r.at500]]) {
          console.log(`  ${n.padEnd(4)} t=${s.msSinceTouchstart} color=${s.target.color} bg=${s.target.backgroundColor} border=${s.target.borderTopColor} groupActive=${s.groupActive} activeCount=${s.activeCount}`);
        }
        console.log(`  changedAt150=${JSON.stringify(r.changedAt150)} changedAt500=${JSON.stringify(r.changedAt500)} held=${r.heldMs}ms`);
        console.log(`  events: ${r.events.map((e) => `${e.type}@${e.ms}${e.groupActive ? '*' : ''}`).join(' ')}`);
        console.log(`  frames=${r.frameCount} anyFrameGroupActive=${r.frameChanges.some((f) => f.groupActive)}`);
        console.log(`  holdRelease hash ${r.hashBefore} -> ${r.afterHoldRelease.hash} (targetVisible=${r.afterHoldRelease.targetStillVisible})`);
        console.log(`  shortTap    hash ${r.shortTap.hashBefore} -> ${r.shortTap.hashAfter} (targetVisible=${r.shortTap.targetStillVisible})`);
      }
      await context.close();
    }
  }

  // CSS compile check - no touch involved, not a result for any control.
  out.cssCompileCheck = [];
  for (const t of TARGETS) {
    const context = await browser.newContext({ ...devices['Pixel 7'], hasTouch: true });
    await context.addInitScript((seed) => { window.__SEED_CONTINUE__ = seed; }, SEED);
    const page = await context.newPage();
    await page.goto(`${baseUrl}/${t.route}`, { waitUntil: 'domcontentloaded', timeout: 90000 });
    const target = page.locator(t.group).first().locator(t.target).first();
    await target.waitFor({ state: 'visible', timeout: 60000 });
    await sleep(1000);
    const cdp = await context.newCDPSession(page);
    await cdp.send('DOM.enable');
    await cdp.send('CSS.enable');
    // Tailwind's group-active: keys off the nearest `.group` ancestor, which for the
    // play badge is the card <div>, not the <button>. Force that element.
    const forcedElement = await target.evaluate((e) => {
      const g = e.closest('.group');
      g.setAttribute('data-e5-force', '1');
      return `${g.tagName.toLowerCase()}.group`;
    });
    const { root } = await cdp.send('DOM.getDocument', { depth: 0 });
    const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: '[data-e5-force]' });
    const read = () => target.evaluate((e, props) =>
      Object.fromEntries(props.map((p) => [p, getComputedStyle(e)[p]])), PROPS);
    const unforced = await read();
    await cdp.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: ['active'] });
    await sleep(600);
    const forcedActive = await read();
    const changed = PROPS.filter((p) => unforced[p] !== forcedActive[p]);
    out.cssCompileCheck.push({ key: t.key, forcedElement, unforced, forcedActive, changed });
    console.log(`\n[cssCompileCheck ${t.key}] forced ${forcedElement} changed=${JSON.stringify(changed)}`);
    for (const p of changed) console.log(`  ${p}: ${unforced[p]} -> ${forcedActive[p]}`);
    await context.close();
  }
} finally {
  await browser.close();
  out.finishedAt = new Date().toISOString();
  writeFileSync(join(outDir, `${mode}-results.json`), JSON.stringify(out, null, 2));
}

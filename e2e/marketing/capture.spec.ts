/* Marketing screenshot capture runner. Iterates the scene registry across the
   requested viewports and writes `<id>.<viewport>.png` to git-ignored
   mockups/marketing-screens/. Driven by playwright.marketing.config.ts
   (Vite in `--mode marketing` → mock mode + VITE_DEMO_CAPTURE=1).

   Run: `npm run capture:marketing` (all desktop) or
   `CAPTURE_SCENE=<id> npm run capture:marketing` (one), or add
   `--project=phone --project=tablet` for responsive variants. */
import { errors, test } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { SCENES, type Viewport } from './scenes';

const OUT = resolve(process.cwd(), 'mockups', 'marketing-screens');
mkdirSync(OUT, { recursive: true });

/* Registry guard (folded in from the dropped vitest, since vitest's include is
   src/** only): fail loudly on a malformed registry before capturing. */
const ids = SCENES.map((s) => s.id);
if (new Set(ids).size !== ids.length) throw new Error('marketing scenes: duplicate scene id');
for (const s of SCENES) {
  if (!s.hash.startsWith('#/')) throw new Error(`marketing scene ${s.id}: hash must start with #/`);
  if (s.search && !s.search.startsWith('?'))
    throw new Error(`marketing scene ${s.id}: search must start with ?`);
}

const onlyScene = process.env.CAPTURE_SCENE; // optional single-scene filter

/* Wait until every <img> on the page has decoded — the book covers are large
   PNGs and won't be painted within a fixed settle. Non-fatal (a broken image
   shouldn't abort the run). */
async function waitForImages(page: import('@playwright/test').Page, sceneId: string) {
  /* Force lazy images (e.g. the continue-listening rail covers) to fetch even
     below the fold. A full-page capture resizes the viewport AFTER this, which
     would otherwise trigger a deferred lazy fetch and paint the cover mid-decode
     (the Coalfall rail cover did exactly this). */
  await page
    .evaluate(() => {
      for (const img of Array.from(document.images))
        if (img.loading === 'lazy') img.loading = 'eager';
    })
    .catch(() => {});

  /* Every <img> has finished loading... */
  let loadWaitFailure: string | null = null;
  await page
    .waitForFunction(
      /* An <img> with no src (a placeholder slot) never loads, so it would hold
         this wait to its full timeout on every scene that has one. */
      () =>
        Array.from(document.images)
          .filter((img) => img.getAttribute('src'))
          .every((img) => img.complete && img.naturalWidth > 0),
      undefined,
      { timeout: 20_000 },
    )
    .catch((err) => {
      loadWaitFailure = err instanceof errors.TimeoutError ? 'timed out' : `failed (${err})`;
    });

  /* ...AND finished decoding. `complete` can be true before the bitmap is
     decoded/painted, so await decode() on each to guarantee a clean frame. */
  const decodeResult = await page
    .evaluate(() =>
      Promise.race([
        Promise.all(
          Array.from(document.images)
            .filter((img) => img.getAttribute('src'))
            .map((img) => img.decode().catch(() => {})),
        ).then(() => 'done' as const),
        /* Bounded like the load wait above: on a cold server a full-size cover
           can still be streaming, and an unbounded decode ran the first scene
           past the 120 s test timeout. The timer resolves a sentinel so a cap
           that fired is told apart from a decode that finished. */
        new Promise<'timeout'>((done) => setTimeout(() => done('timeout'), 20_000)),
      ]),
    )
    .catch(() => 'done' as const);

  /* A capped wait still screenshots (a red run on a slow cover helps nobody),
     but it must not do so silently: name the images that were still pending. */
  if (loadWaitFailure || decodeResult === 'timeout') {
    const pending = await page
      .evaluate(() =>
        Array.from(document.images)
          .filter((img) => img.getAttribute('src') && !(img.complete && img.naturalWidth > 0))
          .map((img) => img.getAttribute('src')),
      )
      .catch(() => [] as string[]);
    console.warn(
      `[capture] ${sceneId}: image ${loadWaitFailure ? `load wait ${loadWaitFailure}` : 'decode wait timed out'} — ` +
        `capturing anyway; still loading: ${pending.length ? pending.join(', ') : '(none incomplete)'}`,
    );
  }
}

for (const scene of SCENES) {
  if (onlyScene && scene.id !== onlyScene) continue;
  const viewports = scene.viewports ?? (['desktop'] as Viewport[]);

  test(`capture ${scene.id}`, async ({ page }, testInfo) => {
    const vp = testInfo.project.name as Viewport;
    test.skip(!viewports.includes(vp), `viewport ${vp} not requested for ${scene.id}`);

    /* Which themes this run writes. The app's default theme preference is
       "system", so emulating `prefers-color-scheme` re-themes it without any
       app change. Default: both light + dark; `CAPTURE_THEME=light|dark` limits
       to one. Output: `<scene>.<viewport>.<theme>.png`.

       A scene may pin itself to a subset (a fixed-treatment surface like the
       exported cast card). Intersect rather than override, so CAPTURE_THEME
       still narrows — and skip an empty intersection rather than silently
       writing a theme the scene disowns. Resolved up here, alongside the
       viewport skip, so a theme-mismatched scene bails before paying for the
       navigation and interaction it would only throw away. */
    const requested = (
      process.env.CAPTURE_THEME ? [process.env.CAPTURE_THEME] : ['light', 'dark']
    ) as ('light' | 'dark')[];
    const themes = scene.themes ? requested.filter((t) => scene.themes!.includes(t)) : requested;
    test.skip(
      themes.length === 0,
      `scene ${scene.id} is ${scene.themes?.join('+')}-only; requested ${requested.join('+')}`,
    );

    /* An export scene does real work after the page is already posed —
       html-to-image walks the node, inlines every stylesheet, re-fetches each
       url() resource under cacheBust, then rasterises. Stacked on top of the
       cold Vite compile the stock 120s budget is already sized for, that was
       enough to blow the deadline (the download event never arrived in time)
       on a cold first run, while the identical scene finishes in ~2s warm. */
    if (scene.downloadAction) test.slow();

    /* Hydrate the library slice first — several views (e.g. the listen cover at
       routes/index.tsx:833) read book data from `s.library.books`, which is
       only populated by visiting the library. On a cold deep-link it would be
       empty. The store persists across hash navigations — but ONLY hash
       navigations: a differing query string forces a full document reload that
       wipes the in-memory store. So the warm visit carries the scene's own
       `search` too, making the second goto a same-document hash change. */
    const search = scene.search ?? '';
    await page.goto('/' + search + '#/');
    await page
      .waitForSelector('[data-testid="book-cover-hollow-tide-1"]', { timeout: 30_000 })
      .catch(() => {});

    await page.goto('/' + search + scene.hash);
    if (scene.waitFor) {
      // Non-fatal by default: if a view never reaches its content selector we
      // still want a screenshot (plus a console note) rather than an aborted
      // run. `strict: true` scenes re-throw instead.
      try {
        await page.waitForSelector(scene.waitFor, { timeout: 20_000 });
      } catch (err) {
        if (scene.strict) throw err;
        console.warn(
          `[capture] ${scene.id}: waitFor "${scene.waitFor}" timed out — capturing anyway`,
        );
      }
    }
    await waitForImages(page, scene.id);

    if (scene.action) {
      try {
        await scene.action(page);
        await page.waitForTimeout(300); // let the modal's open transition settle
      } catch (err) {
        if (scene.strict) throw err;
        console.warn(`[capture] ${scene.id}: action failed — capturing pre-interaction:`, err);
      }
    }

    /* Confirms the action actually reached its target state (unlike
       `waitFor` above, which runs BEFORE `action` and can only ever confirm
       pre-action page state). This is the field every interaction scene in
       this repo's screenshot plan uses to verify a modal opened / a section
       expanded, rather than merely that a click didn't throw. */
    if (scene.waitForAfterAction) {
      try {
        await page.waitForSelector(scene.waitForAfterAction, { timeout: 20_000 });
      } catch (err) {
        if (scene.strict) throw err;
        console.warn(
          `[capture] ${scene.id}: waitForAfterAction "${scene.waitForAfterAction}" timed out — capturing anyway`,
        );
      }
    }

    /* Frame a below-the-fold region (e.g. the continue-listening rail). Non-fatal
       — a missing target shouldn't abort the run. */
    if (scene.scrollTo) {
      await page
        .locator(scene.scrollTo)
        .evaluate((el) => el.scrollIntoView({ block: 'center' }))
        .catch(() => {});
    }

    const fullPage = scene.fullPage ?? process.env.CAPTURE_FULLPAGE === '1';
    /* Full-page screenshots scroll-and-stitch multiple viewport-sized strips
       together. top-bar.tsx's `<header className="sticky top-0 z-40 …">`
       stays pinned to whatever viewport slice was active when Playwright
       captured it, so it gets composited into the stitched image at that
       scroll offset instead of once at the true top — a duplicated/misplaced
       header floating mid-page on any fullPage scene tall enough to need
       more than one strip. Forcing it to `position: static` just for the
       fullPage shot renders it once, in its real DOM position (the top of
       the page). Scoped to `header.z-40` (top-bar.tsx's own z-index, unique
       among this codebase's <header> elements) rather than the broader
       `header.sticky`, which also matches revision-diff.tsx's unrelated
       `sticky top-0 z-10` in-page header — flattening that one too would be
       an unintended regression for any fullPage scene landing on that view. */
    if (fullPage) {
      await page.addStyleTag({ content: 'header.z-40 { position: static !important; }' });
    }
    /* The BuildStamp footer is verbose (version · sha* · branch · time) under a
       dev server, which is what the capture harness runs — never wanted in a
       marketing/wiki shot, and it lands in-frame on short pages (the setup
       checklist board). Hide it for every capture. */
    await page.addStyleTag({
      content: '[data-testid="build-stamp"] { display: none !important; }',
    });
    for (const theme of themes) {
      await page.emulateMedia({ colorScheme: theme });
      await page.waitForTimeout(400); // settle the theme re-render
      const path = resolve(OUT, `${scene.id}.${vp}.${theme}.png`);
      if (scene.downloadAction) {
        /* Export scene: keep the file the app produced rather than a shot of
           the page. Promise.all, not await-then-await — the wait has to be
           armed before the click can fire, and pairing them also keeps the
           wait handled if the click itself throws (a lone pending
           waitForEvent would surface 30s later as an unhandled rejection
           masking the real error). Never non-fatal: an export scene that fell
           back to a screenshot would write a plausible-looking PNG of the
           wrong thing (the modal, chrome and all) under the export's
           filename, which is worse than a red run. */
        const [download] = await Promise.all([
          page.waitForEvent('download', { timeout: 30_000 }),
          scene.downloadAction(page),
        ]);
        await download.saveAs(path);
      } else {
        await page.screenshot({ path, fullPage });
      }
    }
  });
}

import { chromium, errors, type FullConfig } from '@playwright/test';
import { SCENES } from './scenes';
import { warmUpTargets } from './warm-up-targets';

/* Compile every view the run will capture before the first scene starts.
   The webServer check only waits for an HTTP answer; Vite compiles each lazy
   view's code on its first request. On a fresh server the first scene of a run
   paid that compile inside its own 20 s content wait, timed out non-fatally and
   wrote a "Loading..." screenshot under the real file name (preview-flagged,
   desktop, on the v1.17 capture). Because the content waits are non-fatal, the
   test still passed, so neither a retry nor the report caught it.
   One visit per view (the book id is ignored: the code is per view, not per
   book), honouring CAPTURE_SCENE. CAPTURE_SCENE is what scopes this warm-up:
   `-g` / `--project` only filter the tests, and globalSetup runs before that
   filtering, so they do not narrow the visits. Non-fatal: a view that fails to
   warm is compiled by its scene as before. A view that keeps polling (the
   library, when a backend answers /api) never goes network-idle, so each visit
   is capped at 30 s, which is ample for a cold compile. Without a backend the
   library can go idle sooner, so the cap is not assumed to be the library's
   end: a timeout is treated as expected only when the library's content (its
   book covers) has rendered, which proves its code compiled. Any other
   timeout warns, as a real overrun. */
const isLibrary = (url: string) => /#\/$/.test(url);

export default async function warmUp(config: FullConfig) {
  const baseURL = config.projects[0]?.use.baseURL;
  if (!baseURL) return;
  const targets = warmUpTargets(SCENES, baseURL, process.env.CAPTURE_SCENE);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    for (const url of targets) {
      // A hash-only change is a same-document navigation that would not wait
      // for the view; start each visit from a blank page so it is a full load.
      await page.goto('about:blank');
      await page.goto(url, { waitUntil: 'networkidle', timeout: 30_000 }).catch(async (err) => {
        /* The library can poll past the cap (a timeout); that is expected only once its
           content has rendered (its code is compiled by then), not a failure. */
        if (isLibrary(url) && err instanceof errors.TimeoutError) {
          const rendered = await page
            .locator('[data-testid^="book-cover-"]')
            .count()
            .catch(() => 0);
          if (rendered > 0) return;
        }
        console.warn(`[capture] warm-up: ${url} did not settle:`, err);
      });
    }
  } finally {
    await browser.close();
  }
}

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
   book), honouring CAPTURE_SCENE. Non-fatal: a view that fails to warm is
   compiled by its scene as before. A view that keeps polling (the library)
   never goes network-idle, so each visit is capped at 30 s, which is ample
   for a cold compile; that cap is the expected end of the library visit and
   is not warned about, so a warning here is a real overrun. */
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
      await page.goto(url, { waitUntil: 'networkidle', timeout: 30_000 }).catch((err) => {
        /* The library polls, so it always hits the cap (a timeout); that is the expected
           outcome (its code is compiled by then), not a failure. */
        if (isLibrary(url) && err instanceof errors.TimeoutError) return;
        console.warn(`[capture] warm-up: ${url} did not settle:`, err);
      });
    }
  } finally {
    await browser.close();
  }
}

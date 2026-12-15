/* #5963 review — a chapter hydrated without a duration reaches the mock
 * getChapterAudio as '00:00' (chapters-slice: `duration: c.duration ?? '00:00'`),
 * i.e. totalSec = 0. A 1-frame generated MP3 is refused by Chromium
 * (DEMUXER_ERROR_COULD_NOT_OPEN) and the mini player shows "Audio failed to
 * load."; the generated silence is floored so it always opens
 * (src/mocks/audio/silent-mp3.ts). Only a real browser can prove that, which
 * is why this is an e2e and not a unit test. */

import { test, expect } from '@playwright/test';

type Store = {
  getState: () => { chapters: { chapters: Array<Record<string, unknown>> } };
  dispatch: (a: { type: string; payload?: unknown }) => void;
};

test('Preview on a chapter with no duration ("00:00") loads its audio', async ({ page }) => {
  await page.goto('/#/books/sb/generate');
  await expect(page.getByTestId('chapter-row-1-reanalyse')).toBeVisible({ timeout: 10_000 });

  await page.evaluate(() => {
    const store = (window as unknown as { __store__: Store }).__store__;
    store.dispatch({
      type: 'chapters/setChapters',
      payload: store
        .getState()
        .chapters.chapters.map((c, i) => (i === 0 ? { ...c, duration: '00:00' } : c)),
    });
  });

  await page.locator('#chapter-1').getByRole('button', { name: 'Preview' }).click();

  const audio = page.locator('audio');
  await expect(audio).toHaveCount(1, { timeout: 5_000 });
  /* readyState >= 1 (HAVE_METADATA) with a real duration: the file opened. */
  await expect
    .poll(
      async () =>
        audio.evaluate((el: HTMLAudioElement) => (el.src.startsWith('blob:') ? el.duration : -1)),
      {
        timeout: 8_000,
        message: 'the generated silent MP3 should open and report a duration',
      },
    )
    .toBeGreaterThan(0);
  expect(await audio.evaluate((el: HTMLAudioElement) => el.error)).toBeNull();
  await expect(page.getByText('Audio failed to load.')).toHaveCount(0);
});

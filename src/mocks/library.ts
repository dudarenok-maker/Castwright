/* Mock workspace library used when VITE_USE_MOCKS=true.

   The shape matches GET /api/library — the design experience is unchanged
   from the static BOOKS seed in src/data/books.ts. Book IDs keep their
   short prototype slugs ('ns', 'sb', etc.) so the existing hash routes and
   analysis fixtures continue to resolve. */

import type { LibraryResponse } from '../lib/types';

/* #7012 — the one damaged book: its id comes from its folder names. */
export const MOCK_DAMAGED_ROW_ID = 'ellis-ward__standalones__the-salt-ledger';

export const MOCK_LIBRARY: LibraryResponse = {
  authors: [
    {
      name: 'Marin Vale',
      series: [
        {
          name: 'Northern Coast Trilogy',
          seriesMemory: {
            carriedCount: 4, bespokeCount: 3, designedCount: 3, confirmedBookCount: 3, spanBooks: 3,
            perBook: [
              { bookId: 'sb', index: 1, principalCount: 8, carriedPresent: 4 },
              { bookId: 'ns', index: 2, principalCount: 9, carriedPresent: 3 },
              { bookId: 'cc', index: 3, principalCount: 9, carriedPresent: 3 },
            ],
          },
          books: [
            {
              bookId: 'sb',
              title: 'Solway Bay',
              author: 'Marin Vale',
              series: 'Northern Coast Trilogy',
              seriesPosition: 1,
              isStandalone: false,
              status: 'complete',
              chapterCount: 18,
              completedChapters: 18,
              characterCount: 5,
              voiceCount: 5,
              voiceIds: ['narrator', 'v-carrick', 'v-mara', 'v-doran', 'v-elsie'],
              progress: 1.0,
              runtime: '11h 24m',
              lastWorkedOn: '3 days ago',
              coverGradient: ['#6B6663', '#1A1A1A'],
              tags: ['favourite', 'series-1'],
              /* Task 9e — language explicitly set so the badge renders (not
                 the "unset" affordance) on the fixture the e2e suite uses
                 most. */
              language: 'en',
              languageSet: true,
            },
            {
              bookId: 'ns',
              title: 'The Northern Star',
              author: 'Marin Vale',
              series: 'Northern Coast Trilogy',
              seriesPosition: 2,
              isStandalone: false,
              status: 'generating',
              chapterCount: 7,
              completedChapters: 2,
              characterCount: 4,
              voiceCount: 4,
              /* Book 2 reuses narrator/Carrick/Mara from Solway Bay + one new
                 voice — the series-consistency headline. */
              voiceIds: ['narrator', 'v-carrick', 'v-mara', 'v-tane'],
              progress: 0.42,
              runtime: '4h 38m',
              lastWorkedOn: '2 min ago',
              coverGradient: ['#3C194F', '#0F0E0D'],
              pinned: true,
              tags: ['series-1'],
              language: 'en',
              languageSet: true,
            },
            {
              bookId: 'cc',
              title: "Carrick's Compass",
              author: 'Marin Vale',
              series: 'Northern Coast Trilogy',
              seriesPosition: 3,
              isStandalone: false,
              status: 'cast_pending',
              chapterCount: 22,
              completedChapters: 0,
              characterCount: 6,
              voiceCount: 3,
              /* All 3 ready voices were matched from the series library (hence
                 matchedFromLibrary: 3) — every id reused from Solway Bay. */
              voiceIds: ['narrator', 'v-carrick', 'v-doran'],
              matchedFromLibrary: 3,
              lastWorkedOn: 'Yesterday',
              coverGradient: ['#D4A04E', '#7B5A26'],
              tags: [],
              /* Task 9e — language unset on this fixture so the e2e spec can
                 exercise the "Language unset" affordance → guard modal → save
                 golden path. `language` resolves to 'en' for display, but
                 `languageSet: false` is the branch the affordance keys on. */
              language: 'en',
              languageSet: false,
            },
          ],
        },
        {
          name: 'Standalones',
          books: [
            {
              bookId: 'ts',
              title: 'Twilight Stations',
              author: 'Marin Vale',
              series: 'Standalones',
              seriesPosition: null,
              isStandalone: true,
              status: 'analysing',
              chapterCount: 0,
              completedChapters: 0,
              characterCount: 0,
              voiceCount: 0,
              voiceIds: [],
              progress: 0.34,
              lastWorkedOn: 'Just now',
              coverGradient: ['#A43C6C', '#3C194F'],
              tags: ['favourite'],
              /* fe-16 — the workspace's one Russian book, so the library spans
                 >1 language and the En/Русский filter pills render under mocks. */
              language: 'ru',
              languageSet: true,
            },
            {
              /* voices_pending — cast confirmed, generation not started. Reopens
                 on the Cast view (voice design), shows the "Cast ready" badge.
                 The e2e cast-first-landing spec opens this card. */
              bookId: 'tw',
              title: 'The Tidewatcher',
              author: 'Marin Vale',
              series: 'Standalones',
              seriesPosition: null,
              isStandalone: true,
              status: 'voices_pending',
              chapterCount: 9,
              completedChapters: 0,
              characterCount: 5,
              /* Cast is confirmed, so characters carry voice ids (voices may
                 still need designing — voices_pending is about generation not
                 having started, not about design). */
              voiceCount: 5,
              voiceIds: ['narrator', 'v-carrick', 'v-mara', 'v-tane', 'v-brenna'],
              lastWorkedOn: 'Just now',
              coverGradient: ['#243B4A', '#0F0E0D'],
              tags: [],
              language: 'en',
              languageSet: true,
            },
          ],
        },
      ],
    },
    {
      name: 'Ellis Ward',
      series: [
        {
          name: 'Standalones',
          books: [
            {
              bookId: MOCK_DAMAGED_ROW_ID,
              title: 'The Salt Ledger',
              author: 'Ellis Ward',
              series: 'Standalones',
              seriesPosition: null,
              isStandalone: true,
              status: 'unreadable',
              idFromFolder: true,
              folder: 'Ellis Ward/Standalones/The Salt Ledger',
              chapterCount: 0,
              completedChapters: 0,
              characterCount: 0,
              voiceCount: 0,
              voiceIds: [],
              lastWorkedOn: '1 week ago',
              coverGradient: ['#4A3B2A', '#15100B'],
              tags: [],
            },
          ],
        },
      ],
    },
  ],
};

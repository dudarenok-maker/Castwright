# Library Management

The **Books** view (`#/`) is your home library — every book you've uploaded,
grouped by author and then by series, with search, tags, and a status filter
on top. It has two presentations, toggled by the **Cards / Table** control in
the top-right: card view (a visual grid, good for browsing covers) and table
view (dense rows, good for scanning many books at once). Both read the same
underlying data and stay in sync with each other.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/library-management/01-library-covers-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="images/library-management/01-library-covers.png">
  <img alt="Library grid — cards view" src="images/library-management/01-library-covers.png">
</picture>

The header shows your workspace's on-disk root (with a one-click **Copy**),
four running totals (books, total runtime, distinct voices, in-progress
count), a search box (matches title or author), and a status filter (**All /
In progress / Complete**). Every book also carries a **tags** array — once a
book has tags, a chip row appears under the search box (below, `series-1`)
and clicking a chip ANDs it into the current filter; a library with no
tagged books simply doesn't render the row, rather than showing it empty. A
second chip row appears whenever the library spans more than one language —
**English**, **Deutsch**, **Русский** below — and ANDs into the same filter.

Each book carries a **status badge** tracking where it is in the pipeline: **Analysing**, **Cast confirmation** (waiting for you to confirm the detected cast), **Cast ready**, **Generating**, and **Complete**. **Cast ready** is the step between confirming a cast and rendering it — the cast is locked but no audio has been generated yet, so the book is still designing (or waiting on) voices; opening it lands on the **Cast** view rather than the Generate tab, and it counts under the header's **In progress** total right alongside **Generating**. **Not set up** marks a folder that has a manuscript but no book details; add the manuscript as a new book instead. **State unreadable** means Castwright could not read the book's details just then: reload the page, and if that does not help, bring the book back from a full backup with **Import portable bundle**. Neither can be opened, and the menu offers only **Delete book**, which also deletes the finished audio, cast and voice choices in that folder.

## Series grouping

Every book belongs to a series — or, if it's a standalone, to a synthetic
**"Standalones"** group. The **table view** makes this grouping the most
explicit: each series gets its own collapsible section (a chevron toggle plus
a live book count and its own status/runtime/characters/voices columns), with
a **"Standalones"** pseudo-section collecting every standalone book across
every author into one place at the bottom. Below, a four-book series —
*The Hollow Tide*, by Marin Vale — shows exactly this: each entry numbered
(`#1`–`#4`) with its own status (Complete, Generating, Analysing, Cast
confirmation), next to three standalones (English, Russian, German) in their
own section underneath. The card view shows the same grouping as a plain
section heading rather than a collapsible one.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/library-management/02-series-grouping-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="images/library-management/02-series-grouping.png">
  <img alt="Series grouping — table view" src="images/library-management/02-series-grouping.png">
</picture>

Once you've listened across multiple books in a series, a **Series Memory**
chip appears next to the section header, summarising which characters'
voices have carried through from one book to the next — the continuity
[Reviewing Cast & Assigning Voices](Reviewing-Cast-and-Assigning-Voices)
talks about, made visible on the shelf.

## Book bundles

The plan for this page originally called for a screenshot of a **book
bundle** — multiple books grouped or packaged together. That feature doesn't
exist anywhere in the app today. The one feature that uses the word "bundle"
is **Import portable bundle** (visible in the top-right of the screenshot
above) — it imports the backup of one book (see
[Importing a book backup](#importing-a-book-backup)), not a multi-book package. A
follow-up issue is filed to resolve the naming mismatch between this plan and
the shipped feature set (see [#1294](https://github.com/dudarenok-maker/Castwright/issues/1294));
this sub-section is intentionally omitted rather than describing a screenshot
that doesn't exist.

## Importing a book backup

Press **Import portable bundle** and choose a `.portable.zip` file. You make that file with the **Portable bundle** tile — see [Backing up a book](Exporting#backing-up-a-book). If your library already has a book with the same title, author and series, the new one gets **(imported)** added to its title.

**What comes back:** the manuscript, your text corrections, the cast and each character's voice choice, the chapter audio, the cover and the change history.

**What does not:** designed and cloned voices, and your place in the book. On another computer, design or clone those voices again before you make new audio. The audio from the backup still plays.

The message after an import tells you if something is missing:

- **Imported:** and the title, with nothing after it: the backup's cast was confirmed and came with it.
- **This backup has no cast, so voice choices and text corrections may be missing.** A backup made before version 1.19.0 has no cast.
- **Its cast wasn't confirmed yet, so the book needs to be analysed again.** To avoid this, confirm the cast before you back a book up.

The app can import a backup of up to 4 GB. While it imports, it needs free space of about twice the backup's size, for a short time, on the drive that holds your library.

## Everyday actions

Every book card (or table row) has a kebab menu with **Edit details**, **Find
cover image**, **Re-parse manuscript**, **Replace manuscript…**, and **Delete
book**. Re-parsing and replacing both discard cached analysis, cast, and any
generated audio — you'll confirm the cast again afterwards — while the
manuscript file itself (re-parse) or its replacement (replace) stays on disk.
Deleting a book removes its whole directory, including listening history and
stats, and can't be undone.

Next: [Mobile, Tablet & Companion App](Mobile-Tablet-and-Companion-App).

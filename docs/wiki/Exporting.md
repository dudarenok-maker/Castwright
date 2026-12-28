# Exporting

The conversion is the product — the last mile out of Castwright shouldn't feel like an afterthought. This screen covers every way the finished book leaves the app: a straight download, a push to a self-hosted library, a walkthrough into the audiobook app you already use, or a pairing with Castwright's own companion app.

## Choose a format

Five top-level ways to get a finished book out: a single chaptered **M4B**, a **zip of per-chapter MP3s**, a shareable **streaming link**, a **portable bundle** (a backup of one book, to keep or to move to another computer — see [Backing up a book](#backing-up-a-book)), or **captions** (below). Inside the export picker, AAC (M4A) and Opus (Ogg) are available too, for players that prefer them.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/exporting/format-tile-row-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="images/exporting/format-tile-row.png">
  <img alt="The download-a-file tile row — Full audiobook, MP3 ZIP, Streaming link, Portable bundle, Captions" src="images/exporting/format-tile-row.png">
</picture>

## Backing up a book

Open the book's **Listen** view. Under **Or download a file**, press **Download** on the **Portable bundle** tile. You get one file ending in `.portable.zip`. To bring it back, press **Import portable bundle** in your library (see [Library Management](Library-Management#importing-a-book-backup)).

**What is in a backup:**

- the manuscript and the book's details
- your text corrections
- the cast, including which voice each character has
- the chapter audio
- the cover
- the book's change history

**What is not in a backup:**

- **Designed and cloned voices.** The backup remembers which voice each character has, but not the voice itself. On another computer, design or clone those voices again before you make new audio. The audio you already have still plays.
- your place in the book (where you stopped listening)
- earlier takes of a chapter that you kept for comparison
- script review suggestions that you have not applied yet

**Before you back up, confirm the cast.** A book backed up before its cast is confirmed has to be analysed again after you import it.

**Size.** The app can import a backup of up to 4 GB. It refuses a larger one. While it imports, it needs free space of about twice the backup's size, for a short time, on the drive that holds your library.

**Older backups.** A backup made before version 1.19.0 has no cast. Voice choices and text corrections may be missing after you import it. If you still have the book, make a new backup.

## The Castwright Companion app

This screen leads with Castwright's own companion app — **Android today, iOS at launch** — above the listener-app list. Pair a device here with a QR code (or the manual code behind it) and it syncs your library over the home network, plays any chapter instantly over that network even before it's downloaded, downloads books for offline listening, and remembers exactly where you left off, in a real native player with lock-screen controls and a sleep timer. If the maintainer's build has an APK ready to hand out, a **Download .apk** button appears right here too.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/exporting/format-tiles-companion-banner-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="images/exporting/format-tiles-companion-banner.png">
  <img alt="Castwright Companion banner — Google Play / App Store buttons and Pair a device, above the listener-app list" src="images/exporting/format-tiles-companion-banner.png">
</picture>

Below, the banner as it sits today — the stores are still **SOON**, so **Pair a device** is the only live action, right where the listener-app tiles begin underneath it.

## Sending it to the app you already use

Nothing here locks you in — six listener apps get one-tap tiles, each opening the same export picker pre-filled with the right format and a few pointers for that app specifically: **Audiobookshelf**, BookPlayer, Smart AudioBook Player, Apple Books, PocketBook, and Voice. Any other MP3.ZIP- or chaptered-M4B-capable player works too via a manual download — you're never limited to this list.

**Audiobookshelf gets the deepest integration of the six**, because it's a self-hosted library server, not just a player: point it at your Audiobookshelf library folder and Castwright explains exactly what lands where — a single chaptered M4B if you want one file, or a folder of per-chapter MP3s with a `metadata.json` alongside them that Audiobookshelf reads directly. Either way, chapters, cover art, and series metadata arrive already tagged, so the book shows up on your shelf looking like it belongs there — below, exactly that dialog, opened from *The Drowning Bell*'s export tile.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/exporting/03-export-listener-apps-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="images/exporting/03-export-listener-apps.png">
  <img alt="Send to Audiobookshelf dialog — folder path, M4B/MP3 folder toggle" src="images/exporting/03-export-listener-apps.png">
</picture>

## Captions

A finished book can also leave as **captions** — `.srt` or `.vtt` files built straight from the book's own performance, no re-recording needed. The Captions tile sits alongside the download tiles, with three granularities to pick from:

- **Line** — short cues (capped at 7s / 200 characters) that always break on a speaker change, good for burning subtitles onto a video clip.
- **Sentence** — one cue per sentence, read from your current manuscript text rather than the analysis cache, so an edit you made after generating still shows up correctly.
- **Word** — per-word timing via a dedicated Whisper pass over the chapter's audio, for tools that want tight word-level alignment.

Export whole-book or per-chapter, same as the audio formats. If a chapter's audio predates Castwright's newer render-integrity tracking, the export still completes but the queue row carries an amber "unverifiable" warning instead of a hard failure — a nudge to regenerate that chapter if you want the captions guaranteed to match.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/exporting/captions-options-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="images/exporting/captions-options.png">
  <img alt="Export audiobook modal — Captions format, SRT/VTT, Line/Sentence/Word granularity, whole-book/per-chapter scope" src="images/exporting/captions-options.png">
</picture>

## Export queue

Every export you start is tracked here — queued, running, done, or failed, filterable by status with live counts — and it survives a reload, so kicking off a long export and closing the tab doesn't lose it. Each row carries **Download**, **Copy link**, **Remove**, and **Retry** (for a failed export, without starting over from the format picker).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/exporting/export-queue-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="images/exporting/export-queue.png">
  <img alt="Export queue — filterable by status, with a running export mid-progress" src="images/exporting/export-queue.png">
</picture>

## Download over LAN

Switch the export picker to "Download to phone" for a LAN URL plus a QR code — scan it with your phone's camera, no cable and no separate app required, and the file lands straight in its Downloads folder.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/exporting/lan-qr-download-tab-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="images/exporting/lan-qr-download-tab.png">
  <img alt="Export audiobook modal — Download to phone tab with LAN URL and QR code" src="images/exporting/lan-qr-download-tab.png">
</picture>

Below, the same export picker switched to "Download to phone": a format row (M4B, MP3.ZIP, AAC, Opus), the LAN URL, and its QR code side by side, ready to scan.

Next: [Reviewing Cast & Assigning Voices](Reviewing-Cast-and-Assigning-Voices).

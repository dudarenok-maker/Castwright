# E120: companion token scope end to end (#898, PR B)

- **Run date:** 2026-12-04 (15:36 to about 16:35 AEDT). Ticket #4955, parent #4926.
- **Lane:** `claude`.
- **This run was on the Android EMULATOR, not a real phone**, under the owner's ruling of 2026-11-28 (#4953). AVD `Pixel_10_Pro` (Android 17, API 37), emulator 36.6.11.0, headless (`-no-window -no-audio`). No claim here rests on hearing audio.
- **Hardware used:** this Windows box only. No phone, GPU work, sidecar or analyzer.
- **Commit:** `34e3dfda` (`chore/ops-onbox-batch-3`). APK: `flutter build apk --debug` from this worktree, `ai.castwright` 1.15.0+11500000, Flutter 3.44.1. Node v24.22.3.
- **Server:** this worktree's built server (`npm run build`, then `node dist/index.js`) with `LAN_HTTPS=1 NODE_ENV=production` (the `start:lan` shape), a fixed `LAN_AUTH_TOKEN`, `:8443` plus the server's own `:443` forwarder, an mkcert leaf for `castwright.local` / `192.168.86.55`, `DISABLE_AUTOSTART_SIDECAR=1`, and `APP_RUN_DIR` / `USER_SETTINGS_FILE` in a scratch dir. `WORKSPACE_DIR` was this worktree's `castwright-workspace`. The phone reached it at `https://192.168.86.55:8443`.
- **Test data:** *The Coalfall Commission* already rendered in the worktree workspace (chapter 3 3:10, 1,766,829 bytes; chapter 4 12:53, 7,249,893 bytes). A generated test-pattern cover was uploaded to it. Six other books in the workspace had no audio that was used.
- **Cleanup:** the files this run added to the workspace (`device-tokens.json`, the `listen-progress.json` records, Coalfall's `listen-stats.json` and cover) were removed and Coalfall's `.audiobook/` restored from a copy. Emulator, servers, mDNS responders, adb and the Gradle daemons this run started were stopped.

## Departures from the row or the brief

- **"QR":** the emulator camera was not used. The QR payload (`qrPayload` from `POST /api/pair/session`) was delivered as its deep link. On the already-open pairing screen (the re-pair) the deep link did not prefill the form, as in E118, so the three fields were typed.
- **Records seeded from the desktop:** because of #5109, a `listen-progress` record was written from loopback (stamp 2026-12-01, `currentSec` 0) for Coalfall and then for the other six books. Every round-trip success below depends on that.
- **Streaming flag forced:** because of #5110, `{"streamOverLan":true}` was written by hand into the debug app's `settings.json`. That is not something a user can do.
- **Pre-scope build:** a real one was used, not a hand-written record. `git archive a11831cf^` (`4be0b3ba`) of `server/`, `scripts/` and `package.json` into a scratch dir (with junctions to this worktree's `node_modules`), run against the same workspace, certs and port.
- **Desktop browser:** Chromium (Playwright) with `--host-resolver-rules="MAP castwright.local 192.168.86.55"`; `castwright.local` did not resolve through Windows DNS on this host. `/api/setup/readiness` was rewritten to `ready:true` for the page, because with the sidecar off the UI redirects to first-run setup.

## Owed bullets

### 1. "Pair a fresh phone (QR)." : PASS

Fresh install, deep link prefilled the form (`01-deeplink-prefill.png`), **Pair** tapped. `device-tokens.json` (`device-tokens-session1.json`, hash redacted):

```
"schema": 3,
{"id": "5a19b9caf17d5c49", "label": "E120 emulator fresh", ..., "scope": "companion", "lastSeenAt": "2026-12-04T04:47:55.497Z"}
```

The camera scan itself was not exercised (see departures).

### 2. "The library works." : PASS

- Library populated with all 7 books; covers appeared; *The Coalfall Commission II*, which has no cover, showed the placeholder icon with no error (`02-library-after-pair.png`).
- The book downloaded: "Downloaded · tap to listen · 16:03" (`06-downloaded.png`); both `audio.mp3` files on the phone, 1,766,829 and 7,249,893 bytes, equal to the server's.
- A chapter played offline: Wi-Fi and mobile data off, `ping` gave `connect: Network is unreachable`, `dumpsys media_session` showed `PLAYING(3), position=5661` at 15:52:53 and `position=26062` at 15:53:14; an `AudioTrack` for the app was `state:started` (`08-offline-playing.png`).

### 3. "Stream an undownloaded chapter over LAN (row 5)." : FAIL (#5110)

The shipped app has no way to do it:

- Tapping a "Not downloaded" book does nothing (`03-tap-undownloaded-nothing.png`; `library_pane.dart` gives it `onTap: null`).
- Settings, scrolled to the end, has no streaming switch (`04-settings-top.png`, `05-settings-bottom-no-stream-switch.png`). The only "Stream over LAN" switch is in `SettingsScreen`, which nothing instantiates; `streamOverLan` defaults to `false`.
- With chapter 3's file deleted from the phone and default settings, tapping the chapter did not play it (`10-missing-chapter-default-settings.png`; the media session stayed `PAUSED(2)`).

Supplementary, **not a pass**: with the flag forced by hand and the same file absent (`chapter 3 dir on the phone: total 0`), it streamed: `PLAYING(3)` position 20095 then 30291 (`stream.txt`, `11-forced-flag-streaming.png`), with no denial line. So the transport and the allowlist row work; the setting is unreachable.

### 4. "The waveform renders (row 4...)." : PASS

Peak bars, not the plain bar, for chapter 3 with the network off (`07-waveform-offline.png`); played portion fills as it plays (`08-offline-playing.png`); chapter 4's own shape at `09-chapter4-end.png`.

### 5. "Position and status round-trip." : FAIL (#5109)

**As the app ships, with books that have no desktop record:** played to 84,269 ms, paused, left the player, Wi-Fi back, then another Wi-Fi off/on and 40 s. `GET listen-progress -> null [HTTP 200]`, no `listen-progress.json`, no `listen-stats.json`, while the phone held `playback ... 84269` and `listen_stats_buffer ... 81` seconds (`roundtrip.txt` A, A2, B2). logcat (`logcat-sync-exception.txt`):

```
Unhandled Exception: ApiException(200): Expected a JSON object from /api/books/castwright__coalfall-saga__the-coalfall-commission/listen-progress.
#2 ResumeSyncService.syncBook  #3 ResumeSyncService.syncAll  #5 AutoSyncService.maybeSync
```

**Controls:** after seeding a record for Coalfall only, one Wi-Fi off/on pushed `"currentSec":84.269,"updatedAt":"2026-12-04T04:54:12.075Z"` (B1), but listening time still did not flush, with the same exception for `...commission-ii`. After seeding every book, `listen-stats.json` appeared with `"seconds": 81` and the phone buffer emptied (C).

**With every book seeded, each part worked** (not a pass for the bullet):

- Position: chapter 4, `"currentSec": 411.871` (D); desktop Listen view shows "Resume at 6:51" (`12-desktop-listen-resume.png`).
- Listening time: `"seconds": 171` (D1); desktop stats page "You've listened for 3m across 1 book, finishing 1." (`13-desktop-stats.png`).
- Finishing: playing out chapter 4 wrote `"finished": true, "finishedAt": "2026-12-04T05:01:08.589Z"`.

### 6. "Zero denials." : PASS

`grep '\[lan-auth\] scope-denied'`: **0** on the first current-build server log when the app session had ended (16:08:04, includes the forced stream); **0** on `server-3-current-upgraded.txt`; **0** on `server-4-current-repair-and-browser.txt` (re-pair, repeat checks, forced stream, browser). `denial-grep.txt`.

Positive control for the grep, run after that first count: a companion token minted from the host's LAN IP got `200` on `/api/library/sync-manifest` and `{"error":"scope-denied","scope":"companion"} [HTTP 403]` on `/api/library`, which logged

```
2026-12-04 16:08:35.948 [lan-auth] scope-denied companion device "E120 grep control" (d7aa1e78cfaa34b4): GET /api/library
```

That is the one line in `server-1-current-fresh-pair.txt` (`denials-control.txt`). Limit: streaming was only exercised with the forced flag.

### 7. "The legacy case." : PASS

- App data cleared, pre-scope server (`4be0b3ba`) started, phone paired. The record it wrote (`device-tokens-legacy-prescope.json`): `"schema": 2`, `{"id": "dd9fdcf425cfc1e2", "label": "E120 emulator legacy", ... "lastSeenAt": "2026-12-04T05:10:14.550Z"}`, **no `scope`**.
- Book downloaded fully from that server (`14-prescope-paired.png`, `15-prescope-downloaded.png`).
- App force-stopped, server replaced by the current build (16:13:41), app opened: it went to **Pair a device**, not "computer offline" (`16-after-upgrade-pairing-screen.png`).
- Direct check of the answer (`legacy-401.txt`): a hand-written record without scope got `[HTTP 401]` "Missing or invalid LAN access token..."; the same shape with `scope: companion` got `200`. Both control records were revoked afterwards.

### 8. "Re-pair once." : FAIL (#5109, #5110)

The re-pair itself is good: **one** re-pair (16:16:37, record `e72a782ab3551623`, `scope: companion`, `schema` 3), then two Wi-Fi off/on cycles and an app restart all stayed on the library, no pairing screen, no further device record (`22-no-loop-toggle1-toggle2-restart.png`, `device-tokens-after-repair.json`, `loop-devices.txt`). No loop.

Right after pairing the library showed an "Offline" chip, with `TimeoutException after 0:00:04` in logcat, and listed every book as downloaded (`18-after-repair-offline-chip.png`). One tap on the chip brought it online (`19-after-repair-online.png`).

Repeated checks:

- Library and covers: worked.
- Waveform: rendered (`20-after-repair-waveform.png`).
- Stream: only with the forced flag (`PLAYING(3)` 11678 then 19436, no file on the phone, `21-after-repair-forced-stream.png`). Fails as shipped, #5110.
- Position, time, shelf: `currentSec 34.13`, a second session with `"seconds": 30`, and after playing out chapter 4 `"finished": true, "finishedAt": "2026-12-04T05:20:28.380Z"` (`after-repair.txt`), but only with the desktop records seeded. Fails on unseeded books, #5109.

### 9. "Negative control." : PASS

`POST /api/devices/pair-session` (loopback) returned `friendlyUrl: https://castwright.local/#/pair?c=...`. Chromium opened it over the LAN address through the `:443` forwarder with certificate checking on. Before pairing, `/api/library` was `401`. The page asked "Authorize this browser?"; after **Authorize**: `POST /api/pair/redeem-browser 201`, cookie `__Host-cw_lan` (Secure, HttpOnly, SameSite=Strict), new record `scope=full`. The full desktop UI then worked: library with 7 books (`24-browser-library.png`), the Listen view with chapter audio `200` (`25-browser-listen.png`), the account page, and in-page fetches of `/api/library`, `/api/user/settings`, `/api/devices`, `/api/info` all `200` (`browser.txt`). The only non-2xx after pairing in that log are `404`s for things that do not exist (`analysis/state`, `companion/apk`).

## Defects filed

- #5109: the companion never syncs position or listening time while any book has no desktop `listen-progress` record.
- #5110: the companion has no reachable "Stream over LAN" setting.

Not filed (no criterion of this row covers them): the deep link not prefilling an already-open pairing screen; the offline library listing never-downloaded books as downloaded.

**Row verdict: KEEP — still owed: bullet 3 (stream an undownloaded chapter: no reachable setting, #5110), bullet 5 (position and status round-trip: sync aborts on books with no desktop record, #5109), bullet 8 (re-pair once: no loop seen, but its stream and round-trip checks fail for #5110 and #5109)**

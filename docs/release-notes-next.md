<!--
Release notes for the NEXT version (technical register — this IS the GitHub
release body). bump-version.mjs feeds this file verbatim as the annotated-tag
message → release.yml, and uses it by DEFAULT (no --notes-file needed).
Everything in this HTML comment is invisible in the rendered release, so it
never leaks into the body.

TWO-FILE SHAPE (v1.15.0 onward when a cycle outgrows the limit): GitHub rejects
a release body over 125,000 characters, so a large cycle keeps the complete
technical changelog in docs/release-notes/vX.Y.Z-full.md (linked from the foot
of this file by an absolute URL pinned to the tag) and this file carries the
condensed body: keep it well under ~60,000 characters. A cycle that fits simply
keeps its full text here and needs no archive. Bug fixes belong in the notes
only if the bug could have affected the previously published version; a fix to
something introduced this cycle is folded into that feature's description.

Keep it current for each release:
  1. Update the version marker below.
  2. Rewrite the body (theme paragraph → ## ✨ Headline features with
     ### … (new) subsections → emoji-themed sections → bold-lead bullets with
     (#PR) refs → **Full changelog:** vPREV...vNEW footer). v1.7.0 is the
     canonical example; see CONTRIBUTING.md "Release notes".

The marker is what bump-version checks: if it doesn't match the version being
cut, the bump refuses (so a stale file can't ship as the body). The
user-facing, brand-voice notes live separately in RELEASE_NOTES.md (#/release-notes).

release-notes-next-version: 1.17.0

Cycle opened 2026-12-11 (v1.16.0 shipped 2026-12-11; first PR of the new
cycle reopens this file per CONTRIBUTING.md "Release notes"). Populated
PR-by-PR as the v1.17.0 cycle progresses — do not reconstruct from git
history at cut time.
-->

_Theme paragraph for v1.17.0: to be written before the cut._

## 🔌 Sync & server infrastructure

- **Deleting a library voice no longer refuses over a book with no cast characters (#5491).** A confirmed book whose cast has no characters was never marked handled by `clearLibraryVoiceReferences`'s walk, so any book move during `DELETE /voice-library/:id?confirm=1` answered a retryable `409 scan_blind` although nothing was missed. The re-list now treats a book with no characters as out of scope (`workspace/move-relist.ts` passes the folder to the scope test, which may be async; the clear walk reads the cast), and the re-list's unchanged-epoch early return and the fan-out's series scope are pinned by tests (no behaviour change for those two).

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

release-notes-next-version: 1.18.0

Cycle opened 2026-12-16 (v1.17.0 shipped; first PR of the new cycle reopens
this file per CONTRIBUTING.md "Release notes"). Populated PR-by-PR as the
v1.18.0 cycle progresses — do not reconstruct from git history at cut time.
-->

## 🛠️ Fixes

- **The export modal's Cancel no longer shares a slot with Submit (#5971).** The footer rendered one primary-slot button that changed role in place (Cancel while a job was queued or in progress, otherwise Submit), so a click aimed at Cancel could land on a Submit that replaced it as the job finished and start a new export. Owner decision 2026-12-16: separate the buttons. While a job is queued or in progress the primary slot keeps `export-submit`, disabled and labelled "Exporting…", and `export-cancel` (same rose styling) is its own element beside it. Distinct nodes were not enough: unmounting Cancel reflowed the right-aligned group and the primary's wider idle label grew over Cancel's old box. Once a job has run, Cancel stays mounted but `invisible`, `disabled` and `aria-hidden` (so its box stays reserved and it is not hit-testable), and the primary and Retry take a fixed `w-48` so a label change never moves them. Retry keeps the primary slot. Pinned by the "keeps Cancel and Submit as distinct elements while a job runs (#5971)" case in `src/modals/export-audiobook.test.tsx` and by `e2e/exports-cancel-position.spec.ts`, which samples `elementFromPoint` across Cancel's old box after the job settles for the generic download, Voice, Audiobookshelf and Smart AudioBook entries at 412x915 and 1280x900.

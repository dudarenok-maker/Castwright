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

Cycle opened 2026-12-09 (v1.16.0 shipped 2026-12-09; first PR of the new
cycle reopens this file per CONTRIBUTING.md "Release notes"). Populated
PR-by-PR as the v1.17.0 cycle progresses — do not reconstruct from git
history at cut time.
-->

The v1.17.0 cycle is open; its theme paragraph is written at the cut.

## 🔊 Generation quality & reliability

- **The speaker check's audition renders now say so in the server log (#5532).** After a chapter's last event, a Qwen `/synthesize` burst on the character's own tier (up to 8 clips for a character with no in-book anchors) is the score pass building that character's voice reference (`auditionCentroid`), gated on `qa.speaker.enabled`, not on `qa.speaker.autoRepair`; it already ran and is unchanged, but only the sidecar's own lines showed it. `auditionCentroid` now logs one `[render-integrity] speaker-check reference: rendering up to N audition clip(s) ...` line before the first render.

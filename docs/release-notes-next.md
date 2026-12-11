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

Cycle opened 2026-12-11 (v1.16.0 shipped; first PR of the new cycle reopens
this file per CONTRIBUTING.md "Release notes"). Populated PR-by-PR as the
v1.17.0 cycle progresses — do not reconstruct from git history at cut time.
-->

## 🐛 Fixes

- **A scrub that outlasts a book switch no longer seeks a chapter the screen never showed (#5468).** In the Android companion, with the player showing one book while another (the car's) was loaded, holding a drag on the progress bar through the switch to the shown book could jump that book to a different chapter and clear its finished mark: `_seekFraction` checked the drawn chapter once per call, so the later updates of a drag that outlasted `activateBook` passed, and `_activateShownBook` returned `false` instead of awaiting the activation in flight. The drawn chapter is now captured once per gesture, for both the Slider and `WaveformBar`, so a drag is ignored once the book has moved on, and a call made during an activation awaits it. The APK needs a rebuild (`npm run apk:companion`) to carry the fix.

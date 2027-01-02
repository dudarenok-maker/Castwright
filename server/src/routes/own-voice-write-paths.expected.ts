/* #6283 -- the outcome of each write path for each row shape in own-voice-shared-voice-mark.test.ts.
   Each line is `status | row | holder (only when it changed) | shared voice file`. They are main's
   outcomes, except where the row's mark changes them on purpose:
   - a row with her own voice (`ownVoiceId`) is out of every write made by the shared id: a preset
     for the series passes it by, a design or variant gives it its own `voiceId`-less voice and
     leaves the holder alone, and a later book linked to it follows her id, not the shared one.
     A variant on a row linked to an earlier book with no slot is added to the linked voice;
   - a row on the shared voice (`sharedVoiceId`) with the holder in its own book is not read as an
     old Assign, so it keeps `voiceId`;
   - a copy of another character's voice takes the row off the share and drops `voiceId`;
   - an alias taken off the holder that alone tied the row to it takes the row off the share.
   A link to an earlier book stays wherever main keeps it.

   #6391 (plan 317) changed the `hand link` and `a later book links to it` lines: the link is now
   written on the server, a voice of her own or a shared one stays, and a row with no voice takes
   the linked character's. It also changed the `Don't reuse` `no-slot` lines: a voice that came only
   through the link is stored on the row first.

   #6604 changed the eight `rebaseline from the row itself` `no-slot` lines from a 207 refusal to
   the outcome of the same row with a slot: the holder of the shared id plays the named voice.

   #6392 changed the sixteen `linked own` / `unlinked own` lines (with and without `holder-here`)
   of the design paths. Each row has a slot on the holder's uuid:
   - `single design` and `JSON design`: `uuid=wren ... shared file rewritten` is now `uuid=NEW`;
     the design lands on a copy of the row's own and the holder's voice stays;
   - `full-cast job`: the job skips her designed base, so the row is left exactly as it was (the
     link included, which main dropped) and the holder is untouched;
   - `emotion variant`: `wren+angry` is now `NEW+angry`; the variant is made on a copy of her base
     and not beside the holder's.
   - `preset pick` on a linked row (#6391): the confirmed Book Zero above her would change, so the
     answer is the question (409) and nothing is written. */
export const EXPECTED: Record<string, string> = {
  "preset pick | linked own":
    "409 | id=wren shared=- own=wren from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=-",
  "preset pick | linked own holder-here":
    "409 | id=wren shared=- own=wren from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=-",
  "preset pick | linked own no-slot":
    "409 | id=wren shared=- own=wren from=Book Zero factors=y state=reused uuid=- qwen=- kokoro=-",
  "preset pick | linked own no-slot holder-here":
    "409 | id=wren shared=- own=wren from=Book Zero factors=y state=reused uuid=- qwen=- kokoro=-",
  "preset pick | linked shared":
    "409 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=-",
  "preset pick | linked shared holder-here":
    "409 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=-",
  "preset pick | linked shared no-slot":
    "409 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=- qwen=- kokoro=-",
  "preset pick | linked shared no-slot holder-here":
    "409 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=- qwen=- kokoro=-",
  "preset pick | unlinked own":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=wren qwen=wren kokoro=af_heart",
  "preset pick | unlinked own holder-here":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=wren qwen=wren kokoro=af_heart",
  "preset pick | unlinked own no-slot":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=- qwen=- kokoro=af_heart",
  "preset pick | unlinked own no-slot holder-here":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=- qwen=- kokoro=af_heart",
  "preset pick | unlinked shared":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=wren qwen=wren kokoro=af_heart",
  "preset pick | unlinked shared holder-here":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=wren qwen=wren kokoro=af_heart",
  "preset pick | unlinked shared no-slot":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=- qwen=- kokoro=af_heart",
  "preset pick | unlinked shared no-slot holder-here":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=- qwen=- kokoro=af_heart",
  "Auto | linked own":
    "200 | id=old shared=- own=- from=Book Zero factors=y state=reused uuid=zero qwen=zero kokoro=-",
  "Auto | linked own holder-here":
    "200 | id=old shared=- own=- from=Book Zero factors=y state=reused uuid=zero qwen=zero kokoro=-",
  "Auto | linked own no-slot":
    "200 | id=old shared=- own=- from=Book Zero factors=y state=reused uuid=zero qwen=zero kokoro=-",
  "Auto | linked own no-slot holder-here":
    "200 | id=old shared=- own=- from=Book Zero factors=y state=reused uuid=zero qwen=zero kokoro=-",
  "Auto | linked shared":
    "200 | id=old shared=- own=- from=Book Zero factors=y state=reused uuid=zero qwen=zero kokoro=-",
  "Auto | linked shared holder-here":
    "200 | id=old shared=- own=- from=Book Zero factors=y state=reused uuid=zero qwen=zero kokoro=-",
  "Auto | linked shared no-slot":
    "200 | id=old shared=- own=- from=Book Zero factors=y state=reused uuid=zero qwen=zero kokoro=-",
  "Auto | linked shared no-slot holder-here":
    "200 | id=old shared=- own=- from=Book Zero factors=y state=reused uuid=zero qwen=zero kokoro=-",
  "Auto | unlinked own":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=wren qwen=- kokoro=-",
  "Auto | unlinked own holder-here":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=wren qwen=- kokoro=-",
  "Auto | unlinked own no-slot":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=- qwen=- kokoro=-",
  "Auto | unlinked own no-slot holder-here":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=- qwen=- kokoro=-",
  "Auto | unlinked shared":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=wren qwen=- kokoro=-",
  "Auto | unlinked shared holder-here":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=wren qwen=- kokoro=-",
  "Auto | unlinked shared no-slot":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=- qwen=- kokoro=-",
  "Auto | unlinked shared no-slot holder-here":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=- qwen=- kokoro=-",
  "assign | linked own":
    "200 | id=wren shared=- own=wren from=Book Zero factors=y state=reused uuid=wren qwen=lib-1 kokoro=-",
  "assign | linked own holder-here":
    "200 | id=wren shared=- own=wren from=Book Zero factors=y state=reused uuid=wren qwen=lib-1 kokoro=-",
  "assign | linked own no-slot":
    "200 | id=wren shared=- own=wren from=Book Zero factors=y state=reused uuid=- qwen=lib-1 kokoro=-",
  "assign | linked own no-slot holder-here":
    "200 | id=wren shared=- own=wren from=Book Zero factors=y state=reused uuid=- qwen=lib-1 kokoro=-",
  "assign | linked shared":
    "200 | id=wren shared=- own=wren from=Book Zero factors=y state=reused uuid=wren qwen=lib-1 kokoro=-",
  "assign | linked shared holder-here":
    "200 | id=wren shared=- own=wren from=Book Zero factors=y state=reused uuid=wren qwen=lib-1 kokoro=-",
  "assign | linked shared no-slot":
    "200 | id=wren shared=- own=wren from=Book Zero factors=y state=reused uuid=- qwen=lib-1 kokoro=-",
  "assign | linked shared no-slot holder-here":
    "200 | id=wren shared=- own=wren from=Book Zero factors=y state=reused uuid=- qwen=lib-1 kokoro=-",
  "assign | unlinked own":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=wren qwen=lib-1 kokoro=-",
  "assign | unlinked own holder-here":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=wren qwen=lib-1 kokoro=-",
  "assign | unlinked own no-slot":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=- qwen=lib-1 kokoro=-",
  "assign | unlinked own no-slot holder-here":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=- qwen=lib-1 kokoro=-",
  "assign | unlinked shared":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=wren qwen=lib-1 kokoro=-",
  "assign | unlinked shared holder-here":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=wren qwen=lib-1 kokoro=-",
  "assign | unlinked shared no-slot":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=- qwen=lib-1 kokoro=-",
  "assign | unlinked shared no-slot holder-here":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=- qwen=lib-1 kokoro=-",
  "unassign | linked own":
    "200 | id=old shared=- own=- from=Book Zero factors=y state=reused uuid=zero qwen=zero kokoro=-",
  "unassign | linked own holder-here":
    "200 | id=old shared=- own=- from=Book Zero factors=y state=reused uuid=zero qwen=zero kokoro=-",
  "unassign | linked own no-slot":
    "200 | id=old shared=- own=- from=Book Zero factors=y state=reused uuid=zero qwen=zero kokoro=-",
  "unassign | linked own no-slot holder-here":
    "200 | id=old shared=- own=- from=Book Zero factors=y state=reused uuid=zero qwen=zero kokoro=-",
  "unassign | linked shared":
    "200 | id=old shared=- own=- from=Book Zero factors=y state=reused uuid=zero qwen=zero kokoro=-",
  "unassign | linked shared holder-here":
    "200 | id=old shared=- own=- from=Book Zero factors=y state=reused uuid=zero qwen=zero kokoro=-",
  "unassign | linked shared no-slot":
    "200 | id=old shared=- own=- from=Book Zero factors=y state=reused uuid=zero qwen=zero kokoro=-",
  "unassign | linked shared no-slot holder-here":
    "200 | id=old shared=- own=- from=Book Zero factors=y state=reused uuid=zero qwen=zero kokoro=-",
  "unassign | unlinked own":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=wren qwen=- kokoro=-",
  "unassign | unlinked own holder-here":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=wren qwen=- kokoro=-",
  "unassign | unlinked own no-slot":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=- qwen=- kokoro=-",
  "unassign | unlinked own no-slot holder-here":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=- qwen=- kokoro=-",
  "unassign | unlinked shared":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=wren qwen=- kokoro=-",
  "unassign | unlinked shared holder-here":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=wren qwen=- kokoro=-",
  "unassign | unlinked shared no-slot":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=- qwen=- kokoro=-",
  "unassign | unlinked shared no-slot holder-here":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=- qwen=- kokoro=-",
  "copy | linked own":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=NEW qwen=NEW kokoro=-",
  "copy | linked own holder-here":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=NEW qwen=NEW kokoro=-",
  "copy | linked own no-slot":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=NEW qwen=NEW kokoro=-",
  "copy | linked own no-slot holder-here":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=NEW qwen=NEW kokoro=-",
  "copy | linked shared":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=NEW qwen=NEW kokoro=-",
  "copy | linked shared holder-here":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=NEW qwen=NEW kokoro=-",
  "copy | linked shared no-slot":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=NEW qwen=NEW kokoro=-",
  "copy | linked shared no-slot holder-here":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=NEW qwen=NEW kokoro=-",
  "copy | unlinked own":
    "200 | id=- shared=- own=- from=- factors=- state=tuned uuid=NEW qwen=NEW kokoro=-",
  "copy | unlinked own holder-here":
    "200 | id=- shared=- own=- from=- factors=- state=tuned uuid=NEW qwen=NEW kokoro=-",
  "copy | unlinked own no-slot":
    "200 | id=- shared=- own=- from=- factors=- state=tuned uuid=NEW qwen=NEW kokoro=-",
  "copy | unlinked own no-slot holder-here":
    "200 | id=- shared=- own=- from=- factors=- state=tuned uuid=NEW qwen=NEW kokoro=-",
  "copy | unlinked shared":
    "200 | id=- shared=- own=- from=- factors=- state=tuned uuid=NEW qwen=NEW kokoro=-",
  "copy | unlinked shared holder-here":
    "200 | id=- shared=- own=- from=- factors=- state=tuned uuid=NEW qwen=NEW kokoro=-",
  "copy | unlinked shared no-slot":
    "200 | id=- shared=- own=- from=- factors=- state=tuned uuid=NEW qwen=NEW kokoro=-",
  "copy | unlinked shared no-slot holder-here":
    "200 | id=- shared=- own=- from=- factors=- state=tuned uuid=NEW qwen=NEW kokoro=-",
  "Don't reuse | linked own":
    "200 | id=wren shared=- own=wren from=- factors=y state=generated uuid=NEW qwen=NEW kokoro=-",
  "Don't reuse | linked own holder-here":
    "200 | id=wren shared=- own=wren from=- factors=y state=generated uuid=wren qwen=wren kokoro=-",
  "Don't reuse | linked own no-slot":
    "200 | id=wren shared=- own=wren from=- factors=y state=generated uuid=NEW qwen=NEW kokoro=-",
  "Don't reuse | linked own no-slot holder-here":
    "200 | id=wren shared=- own=wren from=- factors=y state=generated uuid=NEW qwen=NEW kokoro=-",
  "Don't reuse | linked shared":
    "200 | id=wren shared=- own=wren from=- factors=y state=generated uuid=NEW qwen=NEW kokoro=-",
  "Don't reuse | linked shared holder-here":
    "200 | id=wren shared=- own=wren from=- factors=y state=generated uuid=wren qwen=wren kokoro=-",
  "Don't reuse | linked shared no-slot":
    "200 | id=wren shared=- own=wren from=- factors=y state=generated uuid=NEW qwen=NEW kokoro=-",
  "Don't reuse | linked shared no-slot holder-here":
    "200 | id=wren shared=- own=wren from=- factors=y state=generated uuid=NEW qwen=NEW kokoro=-",
  "Don't reuse | unlinked own":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=NEW qwen=NEW kokoro=-",
  "Don't reuse | unlinked own holder-here":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=wren qwen=wren kokoro=-",
  "Don't reuse | unlinked own no-slot":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=NEW qwen=- kokoro=-",
  "Don't reuse | unlinked own no-slot holder-here":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=NEW qwen=- kokoro=-",
  "Don't reuse | unlinked shared":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=NEW qwen=NEW kokoro=-",
  "Don't reuse | unlinked shared holder-here":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=wren qwen=wren kokoro=-",
  "Don't reuse | unlinked shared no-slot":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=NEW qwen=- kokoro=-",
  "Don't reuse | unlinked shared no-slot holder-here":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=NEW qwen=- kokoro=-",
  "full-cast job | linked own":
    "200 | id=wren shared=- own=wren from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=-",
  "full-cast job | linked own holder-here":
    "200 | id=wren shared=- own=wren from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=-",
  "full-cast job | linked own no-slot":
    "200 | id=- shared=- own=- from=Book Zero factors=y state=reused uuid=NEW qwen=NEW kokoro=-",
  "full-cast job | linked own no-slot holder-here":
    "200 | id=- shared=- own=- from=Book Zero factors=y state=reused uuid=NEW qwen=NEW kokoro=-",
  "full-cast job | linked shared":
    "200 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=-",
  "full-cast job | linked shared holder-here":
    "200 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=-",
  "full-cast job | linked shared no-slot":
    "200 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=NEW qwen=NEW kokoro=-",
  "full-cast job | linked shared no-slot holder-here":
    "200 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=NEW qwen=NEW kokoro=-",
  "full-cast job | unlinked own":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=wren qwen=wren kokoro=-",
  "full-cast job | unlinked own holder-here":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=wren qwen=wren kokoro=-",
  "full-cast job | unlinked own no-slot":
    "200 | id=- shared=- own=- from=- factors=- state=tuned uuid=NEW qwen=NEW kokoro=-",
  "full-cast job | unlinked own no-slot holder-here":
    "200 | id=- shared=- own=- from=- factors=- state=tuned uuid=NEW qwen=NEW kokoro=-",
  "full-cast job | unlinked shared":
    "200 | id=wren shared=wren own=- from=- factors=- state=tuned uuid=wren qwen=wren kokoro=-",
  "full-cast job | unlinked shared holder-here":
    "200 | id=wren shared=wren own=- from=- factors=- state=tuned uuid=wren qwen=wren kokoro=-",
  "full-cast job | unlinked shared no-slot":
    "200 | id=wren shared=wren own=- from=- factors=- state=tuned uuid=NEW qwen=NEW kokoro=-",
  "full-cast job | unlinked shared no-slot holder-here":
    "200 | id=wren shared=wren own=- from=- factors=- state=tuned uuid=NEW qwen=NEW kokoro=-",
  "single design | linked own":
    "200 | id=- shared=- own=- from=Book Zero factors=y state=reused uuid=NEW qwen=NEW kokoro=-",
  "single design | linked own holder-here":
    "200 | id=- shared=- own=- from=Book Zero factors=y state=reused uuid=NEW qwen=NEW kokoro=-",
  "single design | linked own no-slot":
    "200 | id=- shared=- own=- from=Book Zero factors=y state=reused uuid=NEW qwen=NEW kokoro=-",
  "single design | linked own no-slot holder-here":
    "200 | id=- shared=- own=- from=Book Zero factors=y state=reused uuid=NEW qwen=NEW kokoro=-",
  "single design | linked shared":
    "200 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=- | shared file rewritten",
  "single design | linked shared holder-here":
    "200 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=- | shared file rewritten",
  "single design | linked shared no-slot":
    "200 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=NEW qwen=NEW kokoro=-",
  "single design | linked shared no-slot holder-here":
    "200 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=NEW qwen=NEW kokoro=-",
  "single design | unlinked own":
    "200 | id=- shared=- own=- from=- factors=- state=tuned uuid=NEW qwen=NEW kokoro=-",
  "single design | unlinked own holder-here":
    "200 | id=- shared=- own=- from=- factors=- state=tuned uuid=NEW qwen=NEW kokoro=-",
  "single design | unlinked own no-slot":
    "200 | id=- shared=- own=- from=- factors=- state=tuned uuid=NEW qwen=NEW kokoro=-",
  "single design | unlinked own no-slot holder-here":
    "200 | id=- shared=- own=- from=- factors=- state=tuned uuid=NEW qwen=NEW kokoro=-",
  "single design | unlinked shared":
    "200 | id=wren shared=wren own=- from=- factors=- state=tuned uuid=wren qwen=wren kokoro=- | shared file rewritten",
  "single design | unlinked shared holder-here":
    "200 | id=wren shared=wren own=- from=- factors=- state=tuned uuid=wren qwen=wren kokoro=- | shared file rewritten",
  "single design | unlinked shared no-slot":
    "200 | id=wren shared=wren own=- from=- factors=- state=tuned uuid=NEW qwen=NEW kokoro=-",
  "single design | unlinked shared no-slot holder-here":
    "200 | id=wren shared=wren own=- from=- factors=- state=tuned uuid=NEW qwen=NEW kokoro=-",
  "JSON design | linked own":
    "200 | id=- shared=- own=- from=Book Zero factors=y state=reused uuid=NEW qwen=NEW kokoro=-",
  "JSON design | linked own holder-here":
    "200 | id=- shared=- own=- from=Book Zero factors=y state=reused uuid=NEW qwen=NEW kokoro=-",
  "JSON design | linked own no-slot":
    "200 | id=- shared=- own=- from=Book Zero factors=y state=reused uuid=NEW qwen=- kokoro=-",
  "JSON design | linked own no-slot holder-here":
    "200 | id=- shared=- own=- from=Book Zero factors=y state=reused uuid=NEW qwen=- kokoro=-",
  "JSON design | linked shared":
    "200 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=- | shared file rewritten",
  "JSON design | linked shared holder-here":
    "200 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=- | shared file rewritten",
  "JSON design | linked shared no-slot":
    "200 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=NEW qwen=- kokoro=-",
  "JSON design | linked shared no-slot holder-here":
    "200 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=NEW qwen=- kokoro=-",
  "JSON design | unlinked own":
    "200 | id=- shared=- own=- from=- factors=- state=tuned uuid=NEW qwen=NEW kokoro=-",
  "JSON design | unlinked own holder-here":
    "200 | id=- shared=- own=- from=- factors=- state=tuned uuid=NEW qwen=NEW kokoro=-",
  "JSON design | unlinked own no-slot":
    "200 | id=- shared=- own=- from=- factors=- state=tuned uuid=NEW qwen=- kokoro=-",
  "JSON design | unlinked own no-slot holder-here":
    "200 | id=- shared=- own=- from=- factors=- state=tuned uuid=NEW qwen=- kokoro=-",
  "JSON design | unlinked shared":
    "200 | id=wren shared=wren own=- from=- factors=- state=tuned uuid=wren qwen=wren kokoro=- | shared file rewritten",
  "JSON design | unlinked shared holder-here":
    "200 | id=wren shared=wren own=- from=- factors=- state=tuned uuid=wren qwen=wren kokoro=- | shared file rewritten",
  "JSON design | unlinked shared no-slot":
    "200 | id=wren shared=wren own=- from=- factors=- state=tuned uuid=NEW qwen=- kokoro=-",
  "JSON design | unlinked shared no-slot holder-here":
    "200 | id=wren shared=wren own=- from=- factors=- state=tuned uuid=NEW qwen=- kokoro=-",
  "emotion variant | linked own":
    "200 | id=- shared=- own=- from=Book Zero factors=y state=reused uuid=NEW qwen=NEW+angry kokoro=-",
  "emotion variant | linked own holder-here":
    "200 | id=- shared=- own=- from=Book Zero factors=y state=reused uuid=NEW qwen=NEW+angry kokoro=-",
  "emotion variant | linked own no-slot":
    "200 | id=- shared=- own=- from=Book Zero factors=y state=reused uuid=NEW qwen=NEW+angry kokoro=-",
  "emotion variant | linked own no-slot holder-here":
    "200 | id=- shared=- own=- from=Book Zero factors=y state=reused uuid=NEW qwen=NEW+angry kokoro=-",
  "emotion variant | linked shared":
    "200 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=wren qwen=wren+angry kokoro=- | holder: id=- shared=- own=- from=- factors=- state=- uuid=wren qwen=wren+angry kokoro=-",
  "emotion variant | linked shared holder-here":
    "200 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=wren qwen=wren+angry kokoro=- | holder: id=- shared=- own=- from=- factors=- state=- uuid=wren qwen=wren+angry kokoro=-",
  "emotion variant | linked shared no-slot":
    "200 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=zero qwen=zero+angry kokoro=-",
  "emotion variant | linked shared no-slot holder-here":
    "200 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=zero qwen=zero+angry kokoro=-",
  "emotion variant | unlinked own":
    "200 | id=- shared=- own=- from=- factors=- state=tuned uuid=NEW qwen=NEW+angry kokoro=-",
  "emotion variant | unlinked own holder-here":
    "200 | id=- shared=- own=- from=- factors=- state=tuned uuid=NEW qwen=NEW+angry kokoro=-",
  "emotion variant | unlinked own no-slot":
    "200 | id=- shared=- own=- from=- factors=- state=tuned uuid=- qwen=qwen-wren-sparrow+angry kokoro=-",
  "emotion variant | unlinked own no-slot holder-here":
    "200 | id=- shared=- own=- from=- factors=- state=tuned uuid=- qwen=qwen-wren-sparrow+angry kokoro=-",
  "emotion variant | unlinked shared":
    "200 | id=wren shared=wren own=- from=- factors=- state=tuned uuid=wren qwen=wren+angry kokoro=- | holder: id=- shared=- own=- from=- factors=- state=- uuid=wren qwen=wren+angry kokoro=-",
  "emotion variant | unlinked shared holder-here":
    "200 | id=wren shared=wren own=- from=- factors=- state=tuned uuid=wren qwen=wren+angry kokoro=- | holder: id=- shared=- own=- from=- factors=- state=- uuid=wren qwen=wren+angry kokoro=-",
  "emotion variant | unlinked shared no-slot":
    "200 | id=wren shared=wren own=- from=- factors=- state=tuned uuid=- qwen=qwen-wren+angry kokoro=-",
  "emotion variant | unlinked shared no-slot holder-here":
    "200 | id=wren shared=wren own=- from=- factors=- state=tuned uuid=- qwen=qwen-wren+angry kokoro=-",
  "alias removed from the holder | linked own":
    "200 | id=wren shared=- own=wren from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=-",
  "alias removed from the holder | linked own holder-here":
    "200 | id=wren shared=- own=wren from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=-",
  "alias removed from the holder | linked own no-slot":
    "200 | id=wren shared=- own=wren from=Book Zero factors=y state=reused uuid=- qwen=- kokoro=-",
  "alias removed from the holder | linked own no-slot holder-here":
    "200 | id=wren shared=- own=wren from=Book Zero factors=y state=reused uuid=- qwen=- kokoro=-",
  "alias removed from the holder | linked shared":
    "200 | id=wren shared=- own=wren from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=-",
  "alias removed from the holder | linked shared holder-here":
    "200 | id=wren shared=- own=wren from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=-",
  "alias removed from the holder | linked shared no-slot":
    "200 | id=wren shared=- own=wren from=Book Zero factors=y state=reused uuid=- qwen=- kokoro=-",
  "alias removed from the holder | linked shared no-slot holder-here":
    "200 | id=wren shared=- own=wren from=Book Zero factors=y state=reused uuid=- qwen=- kokoro=-",
  "alias removed from the holder | unlinked own":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=wren qwen=wren kokoro=-",
  "alias removed from the holder | unlinked own holder-here":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=wren qwen=wren kokoro=-",
  "alias removed from the holder | unlinked own no-slot":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=- qwen=- kokoro=-",
  "alias removed from the holder | unlinked own no-slot holder-here":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=- qwen=- kokoro=-",
  "alias removed from the holder | unlinked shared":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=wren qwen=wren kokoro=-",
  "alias removed from the holder | unlinked shared holder-here":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=wren qwen=wren kokoro=-",
  "alias removed from the holder | unlinked shared no-slot":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=- qwen=- kokoro=-",
  "alias removed from the holder | unlinked shared no-slot holder-here":
    "200 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=- qwen=- kokoro=-",
  "hand link | linked own":
    "200 | id=old shared=- own=old from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=-",
  "hand link | linked own holder-here":
    "200 | id=old shared=- own=old from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=-",
  "hand link | linked own no-slot":
    "200 | id=old shared=- own=- from=Book Zero factors=y state=reused uuid=zero qwen=zero kokoro=-",
  "hand link | linked own no-slot holder-here":
    "200 | id=old shared=- own=- from=Book Zero factors=y state=reused uuid=zero qwen=zero kokoro=-",
  "hand link | linked shared":
    "200 | id=old shared=wren own=- from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=-",
  "hand link | linked shared holder-here":
    "200 | id=old shared=wren own=- from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=-",
  "hand link | linked shared no-slot":
    "200 | id=old shared=- own=- from=Book Zero factors=y state=reused uuid=zero qwen=zero kokoro=-",
  "hand link | linked shared no-slot holder-here":
    "200 | id=old shared=- own=- from=Book Zero factors=y state=reused uuid=zero qwen=zero kokoro=-",
  "hand link | unlinked own":
    "200 | id=old shared=- own=old from=Book Zero factors=- state=tuned uuid=wren qwen=wren kokoro=-",
  "hand link | unlinked own holder-here":
    "200 | id=old shared=- own=old from=Book Zero factors=- state=tuned uuid=wren qwen=wren kokoro=-",
  "hand link | unlinked own no-slot":
    "200 | id=old shared=- own=- from=Book Zero factors=- state=tuned uuid=zero qwen=zero kokoro=-",
  "hand link | unlinked own no-slot holder-here":
    "200 | id=old shared=- own=- from=Book Zero factors=- state=tuned uuid=zero qwen=zero kokoro=-",
  "hand link | unlinked shared":
    "200 | id=old shared=wren own=- from=Book Zero factors=- state=tuned uuid=wren qwen=wren kokoro=-",
  "hand link | unlinked shared holder-here":
    "200 | id=old shared=wren own=- from=Book Zero factors=- state=tuned uuid=wren qwen=wren kokoro=-",
  "hand link | unlinked shared no-slot":
    "200 | id=old shared=- own=- from=Book Zero factors=- state=tuned uuid=zero qwen=zero kokoro=-",
  "hand link | unlinked shared no-slot holder-here":
    "200 | id=old shared=- own=- from=Book Zero factors=- state=tuned uuid=zero qwen=zero kokoro=-",
  "a preset for the series on the shared id | linked own":
    "204 | id=wren shared=- own=wren from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=- | holder: id=- shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=bm_george",
  "a preset for the series on the shared id | linked own holder-here":
    "204 | id=wren shared=- own=wren from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=- | holder: id=- shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=bm_george",
  "a preset for the series on the shared id | linked own no-slot":
    "204 | id=wren shared=- own=wren from=Book Zero factors=y state=reused uuid=- qwen=- kokoro=- | holder: id=- shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=bm_george",
  "a preset for the series on the shared id | linked own no-slot holder-here":
    "204 | id=wren shared=- own=wren from=Book Zero factors=y state=reused uuid=- qwen=- kokoro=- | holder: id=- shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=bm_george",
  "a preset for the series on the shared id | linked shared":
    "204 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=bm_george | holder: id=- shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=bm_george",
  "a preset for the series on the shared id | linked shared holder-here":
    "204 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=bm_george | holder: id=- shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=bm_george",
  "a preset for the series on the shared id | linked shared no-slot":
    "204 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=- qwen=- kokoro=bm_george | holder: id=- shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=bm_george",
  "a preset for the series on the shared id | linked shared no-slot holder-here":
    "204 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=- qwen=- kokoro=bm_george | holder: id=- shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=bm_george",
  "a preset for the series on the shared id | unlinked own":
    "204 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=wren qwen=wren kokoro=- | holder: id=- shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=bm_george",
  "a preset for the series on the shared id | unlinked own holder-here":
    "204 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=wren qwen=wren kokoro=- | holder: id=- shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=bm_george",
  "a preset for the series on the shared id | unlinked own no-slot":
    "204 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=- qwen=- kokoro=- | holder: id=- shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=bm_george",
  "a preset for the series on the shared id | unlinked own no-slot holder-here":
    "204 | id=wren shared=- own=wren from=- factors=- state=tuned uuid=- qwen=- kokoro=- | holder: id=- shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=bm_george",
  "a preset for the series on the shared id | unlinked shared":
    "204 | id=wren shared=wren own=- from=- factors=- state=tuned uuid=wren qwen=wren kokoro=bm_george | holder: id=- shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=bm_george",
  "a preset for the series on the shared id | unlinked shared holder-here":
    "204 | id=wren shared=wren own=- from=- factors=- state=tuned uuid=wren qwen=wren kokoro=bm_george | holder: id=- shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=bm_george",
  "a preset for the series on the shared id | unlinked shared no-slot":
    "204 | id=wren shared=wren own=- from=- factors=- state=tuned uuid=- qwen=- kokoro=bm_george | holder: id=- shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=bm_george",
  "a preset for the series on the shared id | unlinked shared no-slot holder-here":
    "204 | id=wren shared=wren own=- from=- factors=- state=tuned uuid=- qwen=- kokoro=bm_george | holder: id=- shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=bm_george",
  "a later book links to it | linked own":
    "200 | id=wren-sparrow shared=- own=- from=Book Two factors=- state=- uuid=wren qwen=wren kokoro=-",
  "a later book links to it | linked own holder-here":
    "200 | id=wren-sparrow shared=- own=- from=Book Two factors=- state=- uuid=wren qwen=wren kokoro=-",
  "a later book links to it | linked own no-slot":
    "200 | id=wren-sparrow shared=- own=- from=Book Two factors=- state=- uuid=zero qwen=zero kokoro=-",
  "a later book links to it | linked own no-slot holder-here":
    "200 | id=wren-sparrow shared=- own=- from=Book Two factors=- state=- uuid=zero qwen=zero kokoro=-",
  "a later book links to it | linked shared":
    "200 | id=wren shared=- own=- from=Book Two factors=- state=- uuid=wren qwen=wren kokoro=-",
  "a later book links to it | linked shared holder-here":
    "200 | id=wren shared=- own=- from=Book Two factors=- state=- uuid=wren qwen=wren kokoro=-",
  "a later book links to it | linked shared no-slot":
    "200 | id=wren shared=- own=- from=Book Two factors=- state=- uuid=zero qwen=zero kokoro=-",
  "a later book links to it | linked shared no-slot holder-here":
    "200 | id=wren shared=- own=- from=Book Two factors=- state=- uuid=zero qwen=zero kokoro=-",
  "a later book links to it | unlinked own":
    "200 | id=wren-sparrow shared=- own=- from=Book Two factors=- state=- uuid=wren qwen=wren kokoro=-",
  "a later book links to it | unlinked own holder-here":
    "200 | id=wren-sparrow shared=- own=- from=Book Two factors=- state=- uuid=wren qwen=wren kokoro=-",
  "a later book links to it | unlinked own no-slot":
    "200 | id=wren-sparrow shared=- own=- from=Book Two factors=- state=- uuid=- qwen=- kokoro=-",
  "a later book links to it | unlinked own no-slot holder-here":
    "200 | id=wren-sparrow shared=- own=- from=Book Two factors=- state=- uuid=- qwen=- kokoro=-",
  "a later book links to it | unlinked shared":
    "200 | id=wren shared=- own=- from=Book Two factors=- state=- uuid=wren qwen=wren kokoro=-",
  "a later book links to it | unlinked shared holder-here":
    "200 | id=wren shared=- own=- from=Book Two factors=- state=- uuid=wren qwen=wren kokoro=-",
  "a later book links to it | unlinked shared no-slot":
    "200 | id=wren shared=- own=- from=Book Two factors=- state=- uuid=- qwen=- kokoro=-",
  "a later book links to it | unlinked shared no-slot holder-here":
    "200 | id=wren shared=- own=- from=Book Two factors=- state=- uuid=- qwen=- kokoro=-",
  "rebaseline from the row itself | linked own":
    "200 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=- | holder: id=wren shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=-",
  "rebaseline from the row itself | linked own holder-here":
    "200 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=- | holder: id=wren shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=-",
  "rebaseline from the row itself | linked own no-slot":
    "200 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=- | holder: id=wren shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=-",
  "rebaseline from the row itself | linked own no-slot holder-here":
    "200 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=- | holder: id=wren shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=-",
  "rebaseline from the row itself | linked shared":
    "200 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=- | holder: id=wren shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=-",
  "rebaseline from the row itself | linked shared holder-here":
    "200 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=- | holder: id=wren shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=-",
  "rebaseline from the row itself | linked shared no-slot":
    "200 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=- | holder: id=wren shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=-",
  "rebaseline from the row itself | linked shared no-slot holder-here":
    "200 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=- | holder: id=wren shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=-",
  "rebaseline from the row itself | unlinked own":
    "200 | id=wren shared=wren own=- from=- factors=- state=tuned uuid=wren qwen=wren kokoro=- | holder: id=wren shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=-",
  "rebaseline from the row itself | unlinked own holder-here":
    "200 | id=wren-sparrow shared=- own=- from=- factors=- state=tuned uuid=wren qwen=wren kokoro=- | holder: id=wren-sparrow shared=wren-sparrow own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=-",
  "rebaseline from the row itself | unlinked own no-slot":
    "200 | id=wren shared=wren own=- from=- factors=- state=tuned uuid=wren qwen=wren kokoro=- | holder: id=wren shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=-",
  "rebaseline from the row itself | unlinked own no-slot holder-here":
    "200 | id=wren-sparrow shared=- own=- from=- factors=- state=tuned uuid=wren qwen=wren kokoro=- | holder: id=wren-sparrow shared=wren-sparrow own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=-",
  "rebaseline from the row itself | unlinked shared":
    "200 | id=wren shared=wren own=- from=- factors=- state=tuned uuid=wren qwen=wren kokoro=- | holder: id=wren shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=-",
  "rebaseline from the row itself | unlinked shared holder-here":
    "200 | id=wren shared=wren own=- from=- factors=- state=tuned uuid=wren qwen=wren kokoro=- | holder: id=wren shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=-",
  "rebaseline from the row itself | unlinked shared no-slot":
    "200 | id=wren shared=wren own=- from=- factors=- state=tuned uuid=wren qwen=wren kokoro=- | holder: id=wren shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=-",
  "rebaseline from the row itself | unlinked shared no-slot holder-here":
    "200 | id=wren shared=wren own=- from=- factors=- state=tuned uuid=wren qwen=wren kokoro=- | holder: id=wren shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=-",
  "second rebaseline | linked own":
    "200 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=- | holder: id=wren shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=-",
  "second rebaseline | linked own holder-here":
    "200 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=- | holder: id=wren shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=-",
  "second rebaseline | linked own no-slot":
    "200 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=- | holder: id=wren shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=-",
  "second rebaseline | linked own no-slot holder-here":
    "200 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=- | holder: id=wren shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=-",
  "second rebaseline | linked shared":
    "200 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=- | holder: id=wren shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=-",
  "second rebaseline | linked shared holder-here":
    "200 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=- | holder: id=wren shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=-",
  "second rebaseline | linked shared no-slot":
    "200 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=- | holder: id=wren shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=-",
  "second rebaseline | linked shared no-slot holder-here":
    "200 | id=wren shared=wren own=- from=Book Zero factors=y state=reused uuid=wren qwen=wren kokoro=- | holder: id=wren shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=-",
  "second rebaseline | unlinked own":
    "200 | id=wren shared=wren own=- from=- factors=- state=tuned uuid=wren qwen=wren kokoro=- | holder: id=wren shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=-",
  "second rebaseline | unlinked own holder-here":
    "200 | id=wren shared=wren own=- from=- factors=- state=tuned uuid=wren qwen=wren kokoro=- | holder: id=wren shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=-",
  "second rebaseline | unlinked own no-slot":
    "200 | id=wren shared=wren own=- from=- factors=- state=tuned uuid=wren qwen=wren kokoro=- | holder: id=wren shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=-",
  "second rebaseline | unlinked own no-slot holder-here":
    "200 | id=wren shared=wren own=- from=- factors=- state=tuned uuid=wren qwen=wren kokoro=- | holder: id=wren shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=-",
  "second rebaseline | unlinked shared":
    "200 | id=wren shared=wren own=- from=- factors=- state=tuned uuid=wren qwen=wren kokoro=- | holder: id=wren shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=-",
  "second rebaseline | unlinked shared holder-here":
    "200 | id=wren shared=wren own=- from=- factors=- state=tuned uuid=wren qwen=wren kokoro=- | holder: id=wren shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=-",
  "second rebaseline | unlinked shared no-slot":
    "200 | id=wren shared=wren own=- from=- factors=- state=tuned uuid=wren qwen=wren kokoro=- | holder: id=wren shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=-",
  "second rebaseline | unlinked shared no-slot holder-here":
    "200 | id=wren shared=wren own=- from=- factors=- state=tuned uuid=wren qwen=wren kokoro=- | holder: id=wren shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=-",
};

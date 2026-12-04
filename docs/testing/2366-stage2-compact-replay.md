# Stage-2 compact rebuild: offline replay (#2366)

Task 2 of [plan 298](../features/298-stage2-compact-output.md). It takes the
full-text stage-2 replies a server already left on disk, derives the compact
reply each one would have been, rebuilds it against the body the model was
given, and counts what each rule rejects. It makes no model call and does not
read the workspace.

## How to run it

From the repository root:

```
npx tsx server/scripts/stage2-compact-replay.ts --handoff <dir> [--words 4] [--out <file>]
```

`<dir>` is the `server/handoff/` directory of the checkout or install that ran
the analyses (it is git-ignored). The script opens files there for reading only.
The only file it writes is `--out`; without it the report goes to standard
output. `--words` is the anchor length.

A call is a reply `outbox/<manuscript>-stage2-ch{n}[-c{k}].json` with its prompt
`inbox/<same name>.md`. A call is **skipped** when the reply does not parse as a
full-text stage-2 reply (the server's own tolerant parse) or the prompt is
missing. Rates are shares of the calls replayed.

## Reading the report

- **Both repairs on** is the table the gate reads.
- **Tag-skipping off** shows how many calls only pass because parser tags such as
  `[excited]` are cut out before anchors are matched.
- **Boundary rule off** cannot differ in what it rejects: the rule moves a
  segment's start only over non-words, and no reject rule counts those. Its
  effect is the line under the table, the calls whose rebuilt sentences differ.
  A full-text reply whose sentences keep their dashes and quotes shows 0.
- **First rejects of each rule** quotes up to 200 characters of the book around
  each of the first five rejects of a rule. Do not commit that section for a book
  in copyright.

## The gate

An operator step on the box, after PR A merges: run the script over the replies
left by real analyses, at least one English book and *Ночной дозор*, at least 100
calls in total, and commit the tables to this file.

- **Go:** at most 5% of replayed calls rejected in total, and no single rule
  above 3%.
- **No-go:** more than 10% rejected. Tasks 3 to 8 are not started; the rules are
  redesigned from the table and task 1 is revised.
- **Between 5% and 10%:** each reject class is read. Go only if the rejects are
  replies that today's guard also failed, or a class one rule change removes;
  that change lands (in task 1's module, with its test) before task 3.

The replay tests whether sentence starts the model copied in full can be located
and tile the body. A model writing anchors directly may do better or worse; that
is the shadow run's job.

### Read V7 with this in mind

The derived reply's `end` is the last four words of the whole reply, and V7 also
requires the last segment to contain them. When the last sentence is shorter than
the anchor length and the reply holds more words than that (a chapter ending
`said Anton.`), the call is rejected as `end-missing` although every sentence was
located. This follows from the wire shape and rule V7 as plan 298 words them.
Before reading a V7 count as a model fault, check the examples for this case.

## Worked example: the fixture

Chapter One of `server/src/__fixtures__/the-coalfall-commission.md`, its prompt
built by `buildStage2ChapterInbox`, with the committed full-text reply
`server/src/analyzer/__fixtures__/stage2-compact/coalfall-ch1.full.json`.

Anchor length: 4 words. Skipped: 0 reply not parseable as full-text stage 2, 0 no matching prompt.

Both repairs on:

| Manuscript | Replayed | Skipped | Accepted | Rejected | V1 empty-anchor | V2 anchor-not-found | V3 anchor-mid-word | V4 anchor-ambiguous | V5 leading-gap | V6 segment-spans-lines | V7 end-missing | V8 too-few-segments |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| coalfall | 1 | 0 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| **Total** | 1 | 0 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |

Tag-skipping off:

| Manuscript | Replayed | Skipped | Accepted | Rejected | V1 empty-anchor | V2 anchor-not-found | V3 anchor-mid-word | V4 anchor-ambiguous | V5 leading-gap | V6 segment-spans-lines | V7 end-missing | V8 too-few-segments |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| coalfall | 1 | 0 | 0 | 1 (100.0%) | 0 | 1 (100.0%) | 0 | 0 | 0 | 0 | 0 | 0 |
| **Total** | 1 | 0 | 0 | 1 (100.0%) | 0 | 1 (100.0%) | 0 | 0 | 0 | 0 | 0 | 0 |

Boundary rule off:

| Manuscript | Replayed | Skipped | Accepted | Rejected | V1 empty-anchor | V2 anchor-not-found | V3 anchor-mid-word | V4 anchor-ambiguous | V5 leading-gap | V6 segment-spans-lines | V7 end-missing | V8 too-few-segments |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| coalfall | 1 | 0 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| **Total** | 1 | 0 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |

Calls accepted both ways whose rebuilt sentences differ without the boundary rule: 0.

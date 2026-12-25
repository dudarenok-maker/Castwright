# Agent skill-resolution probe (2026-08-13)

> **The Cline skill-root and mirroring conclusions below are superseded** by the
> [2026-12-25 run](#run-of-2026-12-25-cline-3071) at the end of this file. The
> August text is kept as the record of what was observed then.

Run to decide whether `.claude/skills/pr-review-gate/` needs mirroring for
other agents, per
[the PR review skill design](../superpowers/specs/2026-08-13-pr-review-skill-design.md).

## Method

Each agent was **driven directly and asked what it could see.** Only what an
agent actually reported counts. Two weaker methods were tried first and are
recorded here because both looked conclusive and were not:

- `npx skills list --json` shows this repo's three project skills with
  `"agents": ["Claude Code"]`. That field is the shared CLI's **install
  bookkeeping**, not proof of what any agent resolves.
- Grepping the Cline binary (`@cline/cli-windows-x64/bin/cline.exe`) returns
  `.claude/skills` ×3 and `.agents/skills` ×1. Positive evidence Cline reads
  *a* `.claude/skills`, but **silent on global vs workspace** — which is the
  only distinction that decides anything.

Cline was probed headlessly, with the repo as cwd:

```bash
cline -p -c "C:\Claude\Projects\wt-pr-review-skill" -t 240 \
  "List the skills available to you in this workspace. Do you see one named pr-review-gate?"
```

## Results

> Superseded for Cline on 2026-12-25: 3.0.71 does resolve a workspace
> `.claude/skills/`.

| Agent | Sees project `.claude/skills/`? | Evidence |
|---|---|---|
| Claude Code | **yes** | resolves this repo's three project skills today |
| Cline 3.0.54 | **no** | listed exactly the 23 global skills from `~/.agents/skills/`; answered `pr-review-gate: NO` |
| Gemini CLI, Copilot, Antigravity, Hermes | **not tested** | share `~/.agents/skills/` per the store's own docs; none was driven |

The Cline result is strong rather than vague: it did not merely fail to find
the skill, it returned the exact global set as a fingerprint.

## Cline's subagent

Asked directly, in the same session:

- **Dispatch:** yes — `spawn_agent`, plus `team_spawn_teammate` / `team_run_task`.
- **Context:** *"Fresh empty context. A dispatched sub-agent does not inherit
  our conversation history."* → satisfies the gate's independence requirement.
- **Model selection:** **no.** Neither tool takes a model parameter. Its own
  stderr disclosed the backing model as `deepseek-v4-flash`.

**So a Cline-run pass is genuinely independent but flash-tier.** It satisfies
the design's stated capability ("the strongest tier available to that agent"),
and this line exists so nobody records one as equivalent to an Opus-tier pass.

Caveat held openly: items 2 and 3 are the agent's **self-report about its own
harness**. Item 1 is stronger — a model can observe its own tool list — but
"my subagent starts cold" is a claim about runtime behaviour that was not
independently reproduced.

## Verdict

> Superseded on 2026-12-25: `MIRROR_NEEDED` and `MIRROR_TARGET` no longer apply,
> the mirror and `npm run skills:sync` are retired, and a named agent definition
> can select a model. The `spawn_agent` tool still cannot.

```
MIRROR_NEEDED:        Cline (via the global store, NOT a workspace path)
MIRROR_TARGET:        ~/.agents/skills/pr-review-gate/
CLINE_SUBAGENT_COLD:  yes (self-reported)
CLINE_TIER_SELECTABLE: no — observed deepseek-v4-flash
```

The design had assumed a **workspace** mirror. There is no workspace path to
mirror into: the only store Cline reads is outside the repo. The owner chose
the per-machine install step (`npm run skills:sync`) over dropping the mirror —
see plan Task 8, which carries the two consequences that follow (the drift
guard fails open because its target is in `$HOME`; relative links need a
provenance header).

## Incident during this probe

The first `cline` invocation silently self-updated 3.0.53 → 3.0.54 and left the
install broken mid-flight: `cline`, `cline.cmd` and `cline.ps1` disappeared
from `%APPDATA%\npm`, and the package lost its own `package.json`. Symptoms in
order were a working call, then `MODULE_NOT_FOUND`, then `command not found`.
`npm i -g cline` repaired it (EPERM warnings on the temp dir are cosmetic).
Suspect this before assuming a probe broke something.

## Second run — OWED, not yet performed (2026-08-14)

> **Closed by the 2026-12-25 run.** Answers: (1) `spawn_agent` accepts no name,
> only an inline prompt; a definition is a separate `subagent_<name>` tool.
> (2) No, `~/.agents/agents/` is not read. (3) `modelId:` and `tools:` are
> honoured; `model:` and `effort:` are ignored. Details
> [below](#agent-definitions). The text below is the question as it was posed.

Decision 9 of [the effort-routing design](../superpowers/specs/2026-08-14-model-effort-routing-design.md)
mirrors `model-routing/SKILL.md` into `~/.agents/skills/` (proven — Cline reads
that store) but **deliberately does not mirror the six agent definitions**,
because nothing here establishes that Cline resolves them.

This run is owed before any definition is mirrored. Three questions:

1. Does Cline's `spawn_agent` accept a persona/definition **name**, or only an
   inline prompt?
2. Is `~/.agents/agents/` resolved as a definition store? (It does not exist
   today — checked directly.)
3. If a definition is found, is its **frontmatter honoured** — specifically
   `model:` and `effort:`?

**Do not mirror definitions on a partial answer.** Cline cannot select a
subagent's model (`CLINE_TIER_SELECTABLE: no — observed deepseek-v4-flash`),
so writing files carrying `model: opus` / `effort: xhigh` into a harness that
can honour neither produces a sync that reports files written and changes
nothing — a mirror that looks maintained and governs nothing. Mirror only what
the probe says lands.

## Run of 2026-12-25 (Cline 3.0.71)

Prompted by
[#6221](https://github.com/dudarenok-maker/Castwright/issues/6221). The raw
request logs are not committed.

### Method

- A fake OpenAI-compatible server logged the request Cline sends, so what is
  listed comes from the `skills` tool's own description rather than from a
  model's self-report. Skill and reference bodies were fetched by scripted tool
  calls.
- One uniquely named skill in one root per run. The global skills already on the
  box were the positive control, and `.codex/skills` the negative control.
- Then a real local model was asked to list its skills, once per workspace root
  plus a baseline, in plan mode (`-p`).

Probe hygiene, for the next run: set `CLINE_NO_AUTO_UPDATE=1`, which turns
auto-update off (see the August incident above). A hand-written provider store
without `updatedAt` is silently ignored and Cline then calls OpenAI's cloud, so
block outside traffic.

### Skill roots

| Workspace root | From the repo root | From a subdirectory | From a linked worktree |
|---|---|---|---|
| `.clinerules/skills` | listed | listed | listed |
| `.cline/skills` | listed | listed | listed |
| `.agents/skills` | listed | listed | listed |
| `.claude/skills` | listed | listed | listed |
| `.codex/skills` (negative control) | not listed | not tested | not tested |

- A linked worktree reads its own files, not the main checkout's.
- In a folder that is not a git repo, a root-level skill (tested with
  `.agents/skills` only) is found from the root and **not** from a subdirectory.
- The real model named each workspace root's skill in that root's run, and none
  of them in the baseline.
- The body loads through the `skills` tool. A sibling `references/` file loads
  when given an absolute path. **Not tested:** whether a model finds it unaided.

| Global root | Resolves |
|---|---|
| `~/.agents/skills` | yes |
| `~/.cline/skills` | yes (shown with a scratch home) |
| `~/.claude/skills` | no |
| `~/.clinerules/skills` | no |

### Same name in two places

The skill is listed once. **A global copy wins over every workspace root**, and
`~/.agents` beats `~/.cline`. So a leftover mirrored copy shadows the repo's own
skill. With one name in all four workspace roots and no global copy, the
`.agents/skills` one was loaded (one run).

### Agent definitions

- `spawn_agent` takes only `{systemPrompt, task}`: there is no name parameter.
- A named definition appears as its own `subagent_<name>` tool. They are read
  from `<workspace>/.cline/agents/` (also from a subdirectory of a git repo) and
  `~/.cline/agents/`, as `.yml` (the extension these runs used; `.yaml` was not
  exercised).
- Not read: `.md` files (tried in `.cline/agents` and `.claude/agents`), a
  workspace `.agents/agents`, `.claude/agents` or `.clinerules/agents`, and a
  global `~/.agents/agents`, `~/.claude/agents` or `~/Documents/Cline/Agents`.
- With one name in both places, the **workspace** definition beat the global one
  (the reverse of skills).
- `modelId:` and `tools:` are honoured. `model:` and `effort:` are ignored, and
  there is no effort field: `effort:`, `thinking:` and `reasoningEffort:` all
  left the subagent's request unchanged.
- **Not tested:** a `providerId` for a different provider, and `maxIterations`.

### What this changes

- Workspace `.claude/skills/` is read, so the mirror into `~/.agents/skills/`
  and `npm run skills:sync` are retired. Any copy left there must be deleted by
  hand.
- This is measured for Cline only. The other agents listed above as sharing
  `~/.agents/skills/` (Gemini CLI, Copilot, Antigravity, Hermes, none tested)
  lose these two skills when the copies are deleted, and nothing here shows that
  they read a workspace root.
- This contradicts the August record (3.0.54) that `.claude/skills` is not read,
  and the record that `~/.cline/skills` is dead. **Whether the version or the
  method explains that is unknown.** 3.0.54 was not re-run. (August used `-p`,
  plan mode; on 3.0.71 plan mode still lists the workspace skills.)

import { catalogEntryFor, modelLabel, runLabelSuffixes } from '../../lib/model-label';
import { displayRunModel } from '../../lib/models';
import { useAppSelector } from '../../store';
import { selectAnalyzerSplitIsActive, selectAnalyzerPhase1MinLag } from '../../store/account-slice';
import { selectPhaseModelPick } from '../../store/ui-slice';

export type PhaseChipState =
  | 'pending'
  | 'warming'
  | 'streaming'
  | 'done'
  | 'paused'
  | 'halted'
  | 'needs-action';

/** What the chip shows while the server has not reported a model: the client's
    saved selection, "Starting…" for a live run, or "Model not reported" for a
    run that has started and is not live. */
export type UnreportedModel = 'selection' | 'starting' | 'not-reported';

interface PhaseModelChipProps {
  phaseId: 0 | 1 | 2;
  state: PhaseChipState;
  /** Override the chip label (used by sticky bar to render "Phase N · model").
      Default is just the model name. */
  prefix?: string;
  /** Server-resolved model id, carried from the `model` field on SSE phase
      events. When present, PREFERRED over the Redux-derived selection so the
      chip shows what the server actually ran on rather than the UI default.
      Absent until an event names it; `unreportedModel` decides what shows then. */
  serverModel?: string;
  /** #5156 — what to show while `serverModel` is undefined. 'selection'
      (default) is the Redux-derived saved selection, i.e. the next-run pick.
      'starting' is for a live run, where the saved selection may differ from
      the model the server then runs. 'not-reported' is for a paused, halted or
      needs-action run, for the same reason. */
  unreportedModel?: UnreportedModel;
  /** #3141 step 5 — the manuscript this run belongs to, used to read this
      phase's per-run pick (if any) from PhaseModelSwap. Both call sites (the
      phase card and the sticky bar) sit inside the analysing view and pass it;
      null/undefined → no pick is read. */
  manuscriptId?: string | null;
}

/* Pill displaying the model that ACTUALLY owns a phase, with a state-coloured
   dot. Truthfulness rules (plan 118 — the old chip fabricated a hardcoded
   per-phase default and so claimed "Gemma 4 31B" while the run was really on
   the single default model):
     - Split OFF (no per-phase models saved): both phases run the single
       effective model, so show `displayRunModel` (the per-run model, else the
       saved default in effect).
     - Split ON: show the saved per-phase model. If that phase was left blank
       the server falls through to its own default, which the client can't
       see (it depends on server env) — show an honest "Server default" rather
       than guessing.
   Phase 2 (library match) has no model and is intentionally not surfaced. */
export function PhaseModelChip({
  phaseId,
  state,
  prefix,
  serverModel,
  unreportedModel = 'selection',
  manuscriptId,
}: PhaseModelChipProps) {
  const splitActive = useAppSelector((s) => selectAnalyzerSplitIsActive(s.account));
  const minLag = useAppSelector((s) => selectAnalyzerPhase1MinLag(s.account));
  /* A per-run pick (PhaseModelSwap, for the next run started from this view)
     wins over the saved per-phase model, mirroring PhaseModelSwap's own
     display and the fact that the pick is what the next request will send. */
  const phasePick = useAppSelector((s) =>
    phaseId === 0 || phaseId === 1 ? selectPhaseModelPick(s.ui, manuscriptId, phaseId) : undefined,
  );
  const phaseModel = useAppSelector((s) =>
    phaseId === 0
      ? (phasePick ?? s.account.analyzerPhase0Model)
      : phaseId === 1
        ? (phasePick ?? s.account.analyzerPhase1Model)
        : null,
  );
  /* The model that a single-model run uses for BOTH phases: the per-run pick
     (ui.selectedModel), else the saved default in effect (#5127). Defensive
     read mirroring SeriesPriorPill — some test harnesses
     mount the chip without the ui slice; production always has it. */
  const effectiveSingleModel = useAppSelector((s) =>
    displayRunModel((s as { ui?: { selectedModel?: string | null } }).ui?.selectedModel, s.account),
  );
  /* A per-run override (an explicit pick on the analysis-failed card, e.g.
     qwen3.5:4b chosen to dodge a Gemini block) wins over the saved per-phase
     models AND collapses both phases onto the single override — exactly what
     the server does (analysis.ts precedence priority 2: a per-request `model`
     short-circuits the per-phase split). When it's active the chip must show
     that override for both phases, not the now-shadowed saved phase model.
     Mirrors `requestModel` in analysing.tsx. */
  const overrideActive = useAppSelector(
    (s) => (s as { ui?: { selectedModelExplicit?: boolean } }).ui?.selectedModelExplicit === true,
  );
  const analyzerCatalog = useAppSelector((s) => s.account.analyzerCatalog ?? null);
  if (phaseId === 2) return null;

  /* A per-run pick for this phase counts as split mode for display purposes
     too — it names a model just for this phase's next run, same as a saved
     per-phase split does, and must show it instead of the single effective
     model. */
  const useSingle = overrideActive || (!splitActive && phasePick === undefined);
  const serverDefault = !useSingle && !phaseModel;
  const modelId = useSingle ? effectiveSingleModel : phaseModel;
  /* Prefer the server-reported model id when one has arrived over SSE —
     it reflects what the server ACTUALLY ran on, overriding the client's
     Redux selection. While serverModel is undefined, show the neutral label the
     caller asked for, else the Redux derivation. */
  const neutralLabel =
    serverModel !== undefined || unreportedModel === 'selection'
      ? undefined
      : unreportedModel === 'starting'
        ? 'Starting…'
        : 'Model not reported';
  const label =
    serverModel !== undefined
      ? modelLabel(serverModel, analyzerCatalog)
      : neutralLabel !== undefined
        ? neutralLabel
        : serverDefault
          ? 'Server default'
          : modelId != null
            ? modelLabel(modelId, analyzerCatalog)
            : 'Server default';
  const suffixModel =
    serverModel ??
    (neutralLabel !== undefined || serverDefault ? undefined : (modelId ?? undefined));
  const suffixes = suffixModel ? runLabelSuffixes(catalogEntryFor(suffixModel, analyzerCatalog)) : [];
  const displayLabel = suffixes.length > 0 ? `${label} · ${suffixes.join(' · ')}` : label;

  const meta = (() => {
    if (state === 'streaming') {
      return { tone: 'text-emerald-700 bg-emerald-100/70', dot: 'bg-emerald-500 animate-pulse' };
    }
    if (state === 'warming') {
      return { tone: 'text-ink/50 bg-ink/5', dot: 'bg-ink/30' };
    }
    if (state === 'done') {
      return { tone: 'text-emerald-700 bg-emerald-100/70', dot: 'bg-emerald-500' };
    }
    if (state === 'paused') {
      return { tone: 'text-ink/70 bg-ink/6', dot: 'bg-ink/40' };
    }
    if (state === 'halted') {
      return { tone: 'text-rose-800 bg-rose-100', dot: 'bg-rose-500' };
    }
    if (state === 'needs-action') {
      return { tone: 'text-ink/70 bg-ink/6', dot: 'bg-ink/40' };
    }
    return { tone: 'text-ink/50 bg-ink/5', dot: 'bg-ink/30' };
  })();

  /* Warm-up only means something when the split is actually engaged — Phase 1
     then dispatches `minLag` chapters behind Phase 0. With the split off,
     Phase 1 simply waits for all of Phase 0, so don't promise a handoff.
     PhaseCard already gates the `warming` state on splitActive; this is a
     belt-and-suspenders guard so the sticky bar can't surface it either. */
  const showWarmup = state === 'warming' && phaseId === 1 && splitActive && !overrideActive;
  const title = showWarmup ? `Warms up after chapter ${minLag}` : undefined;

  return (
    <span
      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium ${meta.tone}`}
      data-testid={`phase-model-chip-${phaseId}`}
      data-phase-state={state}
      title={title}
    >
      <span className={`w-1.5 h-1.5 rounded-full ${meta.dot}`} />
      <span className="tabular-nums">
        {prefix ? `${prefix} · ` : ''}
        {displayLabel}
      </span>
      {state === 'streaming' && <span className="text-ink/40">· streaming</span>}
      {state === 'paused' && <span className="text-ink/40">· paused</span>}
      {state === 'halted' && <span className="text-ink/40">· halted</span>}
      {state === 'needs-action' && <span className="text-ink/40">· needs input</span>}
      {showWarmup && <span className="text-ink/40">· warms up after ch. {minLag}</span>}
    </span>
  );
}

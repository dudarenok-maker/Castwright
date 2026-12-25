/* Status popover — the hover/tap/focus-revealed panel anchored to the top-bar
 * Status pill (src/components/top-bar.tsx, StatusPill). Replaces the plan-120
 * click-modal: same four sections (TTS model controls, analysis, generation,
 * pending revisions) but rendered as a small anchored panel with NO dimming
 * backdrop, so it never obscures or dismisses an open cast drawer.
 *
 * Presentational: the StatusPill owns the open-state machine (hover-bridge +
 * focus + click-pin) and passes `open` + the hover/focus handlers + a forwarded
 * `panelRef`. This component just positions + portals + renders.
 *
 * Why portaled (createPortal → document.body): the Status pill lives inside the
 * top bar's `overflow-x-auto` strip, which would clip an in-flow dropdown. The
 * portal + getBoundingClientRect positioning mirrors src/components/
 * searchable-picker.tsx.
 *
 * CRITICAL (the cast-drawer must-pass): clicks inside this panel must NOT close
 * the cast drawer. Two guards: (1) the panel is a separate portaled subtree
 * painted at z-50 above the drawer's z-40 backdrop, so a click on Load/Stop is
 * captured here and never reaches the backdrop's onClick; (2) the panel root
 * stops mousedown/click propagation so the event can't reach ANY document-level
 * dismiss listener (the pill's own outside-close, or any future one). */

import { useLayoutEffect, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import {
  AnalysisPill,
  GenerationPill,
  DesignPill,
  ExportPill,
  type AnalysisPillData,
  type GenerationPillData,
  type DesignPillData,
  type ExportPillData,
} from './top-bar';
import { modelLabel } from '../lib/model-label';
import { analyzerEngineName, type AnalysisEngine } from '../lib/model-id';
import { formatSubstageDetail } from '../lib/substage-progress-text';
import type { AnalyzerCatalog } from '../lib/types';
import { useElapsed } from '../hooks/use-elapsed';
import type { BlockerDiagnosis, SetupReadiness } from '../lib/api';
import { BlockerFixAction } from './blocker-fix-action';

const PANEL_WIDTH = 340;
const ESTIMATED_HEIGHT = 320;
const VIEWPORT_MARGIN = 8;

interface StatusPopoverProps {
  open: boolean;
  /** The pill button — anchor for positioning. */
  anchorRef: RefObject<HTMLElement | null>;
  /** Forwarded to the panel root so the StatusPill's outside-click + hover
      logic can test `contains(target)`. */
  panelRef: RefObject<HTMLDivElement | null>;
  /** Hover-bridge: keep the popover open while the pointer is over the panel. */
  onPointerEnter: () => void;
  onPointerLeave: () => void;
  /** Focus-bridge: keep it open while focus is inside the panel. */
  onFocusCapture: () => void;
  onBlurCapture: () => void;
  /** The <ModelControlPill> cluster Layout builds (ttsPillElement), incl. the
      GPU-busy badge. null when no book is in scope. */
  ttsControls: ReactNode;
  analysis: AnalysisPillData | null;
  /** The active analysis sub-stage (prosody/review) label + progress. Rendered
      as a secondary row in the Analysis section when set. */
  analysisSubstage?: {
    label: string;
    percent: number;
    chapterIndex?: number;
    totalChapters?: number;
    estRemainingMs?: number;
    /** The model/engine actually driving this pass, and whether it's still
        warming up (loading/waiting) or streaming output — plan
        2026-07-14-script-review-progress-heartbeat-model-load-design. */
    model?: string;
    engine?: AnalysisEngine;
    activityState?: 'loading' | 'waiting' | 'streaming';
    activitySince?: number;
    fallbackActive?: boolean;
    fallbackReason?: string;
  } | null;
  generation: GenerationPillData | null;
  design: DesignPillData | null;
  exportPill: ExportPillData | null;
  pendingRevisionsCount: number;
  /** Navigate handlers (wired in Layout via the pills' existing onClick); the
      StatusPill clears its sticky-open after these fire so the panel closes. */
  onOpenRevisions: () => void;
  onGoToAnalysing: () => void;
  onGoToGeneration: () => void;
  onGoToDesign: () => void;
  /** Shared diagnosis, from useSetupDiagnosis() — drives the four
      diagnosis blocks below. Optional so existing callers/tests that don't
      care about diagnosis state aren't forced to pass it; when absent, no
      diagnosis blocks render. */
  readiness?: SetupReadiness | null;
  onDiagnosisRefetch?: () => void;
  /** The analyzer model catalog, so an endpoint model id labels as
      `<endpoint name> · <model>`. Optional — absent, ids fall back to their raw form. */
  analyzerCatalog?: AnalyzerCatalog | null;
  onGoToExport: () => void;
}

function Section({
  title,
  testid,
  children,
}: {
  title: string;
  testid: string;
  children: ReactNode;
}) {
  return (
    <section data-testid={testid} className="py-3 border-b border-ink/10 last:border-b-0">
      <p className="text-[10px] uppercase tracking-widest text-ink/60 font-semibold mb-2">{title}</p>
      {children}
    </section>
  );
}

/** The secondary substage (prosody/review) label + percent row shown under the
    Analysis section, with an optional ETA/chapter-count detail line. Shared by
    both Analysis-section branches — full analysis + substage, and substage-only
    — which differ only in whether the row spans the full section width. */
/** State-aware ticking timer shown under the substage row while the model is
    still warming up. Streaming has no extra line — the normal chapter/ETA
    detail line already conveys progress. */
function SubstageTimer({
  state,
  since,
}: {
  state?: 'loading' | 'waiting' | 'streaming';
  since?: number;
}) {
  const secs = useElapsed(since);
  if (!state) return null;
  const prefix = state === 'loading' ? 'Loading model' : state === 'waiting' ? 'Waiting for model' : null;
  if (!prefix) return null;
  return (
    <span data-testid="substage-timer" className="text-xs text-ink/60 tabular-nums">
      {prefix} · {secs}s
    </span>
  );
}

function SubstageRow({
  analysisSubstage,
  fullWidth,
  analyzerCatalog,
}: {
  analysisSubstage: NonNullable<StatusPopoverProps['analysisSubstage']>;
  fullWidth: boolean;
  analyzerCatalog: AnalyzerCatalog | null;
}) {
  const substageDetailText = formatSubstageDetail(analysisSubstage);
  return (
    <div
      data-testid="substage-row"
      className={`flex flex-col gap-0.5${fullWidth ? ' w-full' : ''}`}
    >
      <div className="flex items-center justify-between text-sm text-ink/70">
        <span>{analysisSubstage.label}</span>
        <span className="tabular-nums">{analysisSubstage.percent}%</span>
      </div>
      {substageDetailText && (
        <span data-testid="substage-detail" className="text-xs text-ink/60 tabular-nums">
          {substageDetailText}
        </span>
      )}
      {analysisSubstage.model && (
        <span data-testid="substage-engine-model" className="text-xs text-ink/60">
          {analyzerEngineName(analysisSubstage.engine)} ·{' '}
          {modelLabel(analysisSubstage.model, analyzerCatalog)}
        </span>
      )}
      <SubstageTimer state={analysisSubstage.activityState} since={analysisSubstage.activitySince} />
      {analysisSubstage.fallbackActive && (
        <span data-testid="substage-fallback-note" className="text-xs text-magenta">
          {analysisSubstage.fallbackReason ?? 'Switched to the fallback analyzer'}
        </span>
      )}
    </div>
  );
}

/** Renders a blocker's message + fix action inside a Section, or nothing when
    the blocker is passing. Shared by the Voice engines / Analysis sections. */
function DiagnosisBlock({ diagnosis, onDone }: { diagnosis: BlockerDiagnosis; onDone: () => void }) {
  if (diagnosis.status === 'pass') return null;
  if (diagnosis.status === 'warn') {
    return (
      <div className="mt-2 space-y-1.5">
        <p className="text-sm text-amber-700/80">{diagnosis.message}</p>
        {/* Renders a button for the failed runtime update only. */}
        <BlockerFixAction diagnosis={diagnosis} onDone={onDone} />
      </div>
    );
  }
  return (
    <div className="mt-2 space-y-1.5">
      <p className="text-sm text-ink/70">{diagnosis.message}</p>
      {/* With no button, the remediation is the only way out. */}
      {!diagnosis.action && diagnosis.remediation && (
        <p className="text-sm text-ink/60">{diagnosis.remediation}</p>
      )}
      <BlockerFixAction diagnosis={diagnosis} onDone={onDone} />
    </div>
  );
}

export function StatusPopover({
  open,
  anchorRef,
  panelRef,
  onPointerEnter,
  onPointerLeave,
  onFocusCapture,
  onBlurCapture,
  ttsControls,
  analysis,
  analysisSubstage,
  generation,
  design,
  exportPill,
  pendingRevisionsCount,
  onOpenRevisions,
  onGoToAnalysing,
  onGoToGeneration,
  onGoToDesign,
  readiness,
  onDiagnosisRefetch,
  analyzerCatalog = null,
  onGoToExport,
}: StatusPopoverProps) {
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  /* Position under the pill, right-aligned (bottom-end). Flip above only if it
     would spill past the viewport bottom. Tracks scroll/resize like the
     searchable-picker. */
  useLayoutEffect(() => {
    if (!open) return;
    function compute() {
      const el = anchorRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const spillsBelow = rect.bottom + ESTIMATED_HEIGHT > vh - VIEWPORT_MARGIN;
      const top = spillsBelow
        ? Math.max(VIEWPORT_MARGIN, rect.top - ESTIMATED_HEIGHT - 6)
        : rect.bottom + 6;
      let left = rect.right - PANEL_WIDTH; // right-aligned to the pill
      left = Math.min(Math.max(VIEWPORT_MARGIN, left), vw - PANEL_WIDTH - VIEWPORT_MARGIN);
      setPos({ top, left });
    }
    compute();
    window.addEventListener('scroll', compute, true);
    window.addEventListener('resize', compute);
    return () => {
      window.removeEventListener('scroll', compute, true);
      window.removeEventListener('resize', compute);
    };
  }, [open, anchorRef]);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      ref={panelRef}
      data-testid="status-popover"
      role="group"
      aria-label="Status detail"
      className="fixed z-50 bg-white border border-ink/15 rounded-2xl shadow-float px-4 py-1 fade-in"
      style={{
        top: pos?.top ?? 0,
        left: pos?.left ?? 0,
        width: `min(92vw, ${PANEL_WIDTH}px)`,
        visibility: pos ? 'visible' : 'hidden',
      }}
      /* Guard: never let an in-panel mousedown/click reach a document-level
         dismiss listener (the drawer stays open; the popover stays open). */
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onFocusCapture={onFocusCapture}
      onBlurCapture={onBlurCapture}
    >
      {readiness?.blockers.ffmpeg.status === 'fail' && (
        <div
          data-testid="status-popover-ffmpeg-banner"
          className="py-2 px-1 border-b border-ink/10 bg-amber-50/50 -mx-4 -mt-1 mb-1"
        >
          <p className="text-xs font-semibold text-amber-900 px-4">{readiness.blockers.ffmpeg.message}</p>
          <div className="px-4 pt-1">
            <BlockerFixAction diagnosis={readiness.blockers.ffmpeg} onDone={() => onDiagnosisRefetch?.()} />
          </div>
        </div>
      )}
      <Section title="Voice engines" testid="status-popover-tts">
        {ttsControls ?? (
          <p className="text-sm text-ink/60">Voice engine controls appear once a manuscript is open.</p>
        )}
        {readiness && (
          <>
            <DiagnosisBlock diagnosis={readiness.blockers.sidecar} onDone={() => onDiagnosisRefetch?.()} />
            <DiagnosisBlock diagnosis={readiness.blockers.tts} onDone={() => onDiagnosisRefetch?.()} />
          </>
        )}
      </Section>
      <Section title="Analysis" testid="status-popover-analysis">
        {analysis ? (
          <div className="flex flex-col items-start gap-1.5">
            <AnalysisPill data={{ ...analysis, onClick: onGoToAnalysing }} />
            {analysis.model && (
              <span
                data-testid="status-popover-analysis-model"
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium bg-ink/5 text-ink/70"
              >
                <span className="w-1.5 h-1.5 rounded-full bg-ink/30" />
                <span className="tabular-nums">
                  {modelLabel(analysis.model, analyzerCatalog)}
                </span>
              </span>
            )}
            {analysisSubstage && (
              <SubstageRow analysisSubstage={analysisSubstage} fullWidth analyzerCatalog={analyzerCatalog} />
            )}
          </div>
        ) : (
          <>
            {analysisSubstage ? (
              <SubstageRow
                analysisSubstage={analysisSubstage}
                fullWidth={false}
                analyzerCatalog={analyzerCatalog}
              />
            ) : (
              <p className="text-sm text-ink/60">No analysis running.</p>
            )}
          </>
        )}
        {readiness && <DiagnosisBlock diagnosis={readiness.blockers.analyzer} onDone={() => onDiagnosisRefetch?.()} />}
      </Section>
      <Section title="Design" testid="status-popover-design">
        {design ? (
          <DesignPill data={{ ...design, onClick: onGoToDesign }} />
        ) : (
          <p className="text-sm text-ink/60">No voice design running.</p>
        )}
      </Section>
      <Section title="Generation" testid="status-popover-generation">
        {generation ? (
          <GenerationPill data={{ ...generation, onClick: onGoToGeneration }} />
        ) : (
          <p className="text-sm text-ink/60">Nothing generating.</p>
        )}
      </Section>
      <Section title="Export" testid="status-popover-export">
        {exportPill ? (
          <ExportPill data={{ ...exportPill, onClick: onGoToExport }} />
        ) : (
          <p className="text-sm text-ink/60">Nothing exporting.</p>
        )}
      </Section>
      <Section title="Revisions" testid="status-popover-revisions">
        {pendingRevisionsCount > 0 ? (
          <button
            type="button"
            onClick={onOpenRevisions}
            className="inline-flex items-center gap-2 px-3 py-1.5 min-h-[44px] fine-pointer:min-h-0 rounded-full bg-peach/15 hover:bg-peach/25 text-magenta text-xs font-semibold transition-colors"
          >
            {pendingRevisionsCount} revision{pendingRevisionsCount === 1 ? '' : 's'} pending · Open
          </button>
        ) : (
          <p className="text-sm text-ink/60">No pending revisions.</p>
        )}
      </Section>
    </div>,
    document.body,
  );
}

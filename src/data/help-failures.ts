/* fe-29 — maps the shared fs-19 remediation copy (server/src/routes/
   failure-remediations.ts, bundled statically by Vite so Help works offline)
   into ordered, titled entries for the Help view's troubleshooting section.
   The `satisfies Record<FailureCode, string>` pin means a new FailureCode
   without a Help title fails `npm run typecheck` — the contract the spec
   calls "pinned on both ends". */
import {
  FAILURE_REMEDIATIONS,
  type FailureRemediationCopy,
} from '../../server/src/routes/failure-remediations';
import type { components } from '../lib/api-types';

export type FailureCode = components['schemas']['FailureCode'];

export type CategoryId =
  | 'setup'
  | 'engines'
  | 'analysis'
  | 'voices'
  | 'quality'
  | 'cast'
  | 'performance'
  | 'files'
  | 'other';

/* Topical bucket per failure code — pinned total so a new FailureCode without a
   category fails typecheck (mirrors the TITLES pin). */
const CATEGORIES = {
  'vram-spill': 'performance',
  'recycle-storm': 'engines',
  'sidecar-unreachable': 'engines',
  'analyzer-rate-limit': 'analysis',
  'analyzer-daily-quota': 'analysis',
  'analyzer-truncated': 'analysis',
  'analyzer-reasoning-overflow': 'analysis',
  'analyzer-timeout': 'analysis',
  'analyzer-unreachable': 'analysis',
  'analyzer-content-blocked': 'analysis',
  'analyzer-request-rejected': 'analysis',
  'analyzer-invalid-output': 'analysis',
  'analyzer-endpoint-missing': 'analysis',
  'attribution-incomplete': 'analysis',
  'attribution-collapse': 'analysis',
  'attribution-ungrounded': 'analysis',
  oom: 'performance',
  'disk-full': 'files',
  'model-not-loaded': 'engines',
  'synth-timeout': 'engines',
  'xtts-speaker-desync': 'engines',
  'cuda-poisoned': 'performance',
  'gpu-acceleration-unavailable': 'performance',
  'voice-not-designed': 'voices',
  'voice-load-failed': 'voices',
  'cloned-voice-broken': 'voices',
  /* #2260 — contention over a book's own files, so it belongs with the other
     file-level classes rather than with `analysis`, even though the analysis
     run is where it currently surfaces. */
  'lock-contention': 'files',
  'cast-unreadable': 'files',
  'saved-voices-damaged': 'files',
  'saved-edits-unreadable': 'files',
  'language-unset': 'voices',
  auth: 'analysis',
  unknown: 'other',
} satisfies Record<FailureCode, CategoryId>;

const TITLES = {
  'vram-spill': 'GPU out of memory (VRAM)',
  'recycle-storm': 'Voice engine keeps restarting',
  'sidecar-unreachable': 'Voice engine not running',
  'analyzer-rate-limit': 'Analyzer rate-limited',
  'analyzer-daily-quota': 'Analyzer daily quota exhausted',
  'analyzer-truncated': 'Analyzer reply cut short',
  'analyzer-reasoning-overflow': 'Analyzer used its output limit on reasoning',
  'analyzer-timeout': 'Analyzer request ran past its time limit',
  'analyzer-unreachable': 'Analyzer not reachable',
  'analyzer-content-blocked': 'Gemini blocked the chapter (copyright filter)',
  'analyzer-request-rejected': 'Analyzer rejected the request',
  'analyzer-invalid-output': 'Analyzer reply failed validation',
  'analyzer-endpoint-missing': 'Analyzer endpoint cannot be used',
  'attribution-incomplete': 'Chapter attribution incomplete',
  'attribution-collapse': "Chapter cast wasn't used (dialogue collapse)",
  'attribution-ungrounded': 'Analysis returned text that is not in the chapter',
  oom: 'Computer ran out of memory',
  'disk-full': 'Disk full',
  'model-not-loaded': 'Voice engine not loaded yet',
  'synth-timeout': 'Chapter synthesis timed out',
  'xtts-speaker-desync': 'Voice catalog out of sync',
  'cuda-poisoned': 'GPU error (auto-recovering)',
  'gpu-acceleration-unavailable': 'Running on CPU (GPU acceleration unavailable)',
  'voice-not-designed': 'Non-English chapter missing a designed voice',
  'voice-load-failed': 'A voice file could not be loaded',
  'cloned-voice-broken': "Cloned voice can't render as itself",
  'lock-contention': 'Something else had the book open',
  'cast-unreadable': "The book's cast or saved voices couldn't be used",
  'saved-voices-damaged': "The book's saved voices are damaged",
  'saved-edits-unreadable': "The book's saved edits couldn't be read",
  'language-unset': "Book's language not set",
  auth: 'API key or access problem',
  unknown: 'Unrecognised error',
} satisfies Record<FailureCode, string>;

export interface HelpFailureEntry extends FailureRemediationCopy {
  code: FailureCode;
  title: string;
  category: CategoryId;
}

export const HELP_FAILURE_ENTRIES: HelpFailureEntry[] = (
  Object.keys(TITLES) as FailureCode[]
).map((code) => ({
  code,
  title: TITLES[code],
  category: CATEGORIES[code],
  ...FAILURE_REMEDIATIONS[code],
}));

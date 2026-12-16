/* #4013 (plan 302) — the cover tile on the details screen, and the choice it
   sends with Confirm. Default order: the EPUB's own cover, else the first online
   match, else a server-designed placeholder (which confirms as `auto`). A pick
   made in the cover picker is never overridden. */

import { useEffect, useRef, useState } from 'react';
import { api, type StagedDesignedFields } from '../lib/api';
import type { components } from '../lib/api-types';
import type { ChoiceKey, CoverPickerChoice } from '../modals/cover-picker';
import { computeCoverStyle, type CoverFraming } from '../lib/cover-framing';
import { safeImageSrc } from '../lib/safe-url';
import { IconImage } from '../lib/icons';

export type CoverFields = StagedDesignedFields;
export type ConfirmCover = components['schemas']['ConfirmCoverChoice'];
export type CoverProvenance =
  'epub' | 'openlibrary' | 'apple' | 'google' | 'designed' | 'upload' | 'searching';

const SEARCH_DEBOUNCE_MS = 600;
const EXPIRED_MESSAGE = 'Import expired or already consumed. Please re-upload.';

interface Preview {
  key: ChoiceKey;
  url: string;
  framing?: CoverFraming;
}

type Picked = ({ kind: 'preview' } & Preview) | { kind: 'designed' };

type Designed = { url: string } & (
  | { status: 'ok' }
  | { status: 'unavailable' }
  | { status: 'fonts-pending'; script?: 'cjk-sc' | 'cjk-jp' }
);

function provenanceOf(key: ChoiceKey): CoverProvenance {
  if (key === 'embedded') return 'epub';
  if (key === 'upload') return 'upload';
  /* `candidate:<source>:<id>` */
  return key.split(':')[1] as CoverProvenance;
}

export function useStagedCoverChoice(
  tempId: string,
  fields: CoverFields,
  {
    hasEmbeddedCover = false,
    onExpired,
  }: { hasEmbeddedCover?: boolean; onExpired?: (message: string) => void } = {},
) {
  const [picked, setPicked] = useState<Picked | null>(null);
  /* The candidate that has loaded, and those still waiting for their turn. */
  const [found, setFound] = useState<Preview | null>(null);
  const [queue, setQueue] = useState<Preview[]>([]);
  const [lookingUp, setLookingUp] = useState(!hasEmbeddedCover);
  const [designed, setDesigned] = useState<Designed | null>(null);
  const [attempt, setAttempt] = useState(0);
  const expired = useRef(onExpired);
  expired.current = onExpired;

  /* No tempId: the confirm succeeded and the candidate is gone. */
  const wantsSearch = !!tempId && !hasEmbeddedCover && !picked;
  const searched = useRef(false);
  useEffect(() => {
    setQueue([]);
    if (!wantsSearch || !fields.title) {
      setLookingUp(false);
      return;
    }
    setLookingUp(true);
    let stale = false;
    const timer = setTimeout(
      () => {
        searched.current = true;
        api.findStagedCoverCandidates(tempId, { title: fields.title, author: fields.author }).then(
          ({ candidates }) => {
            if (stale) return;
            setQueue(
              candidates.map((c) => {
                const key: ChoiceKey = `candidate:${c.id}`;
                return { key, url: api.stagedCoverPreviewUrl(tempId, key) };
              }),
            );
            if (candidates.length === 0) setFound(null);
            setLookingUp(false);
          },
          () => {
            if (!stale) setLookingUp(false);
          },
        );
      },
      searched.current ? SEARCH_DEBOUNCE_MS : 0,
    );
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [tempId, wantsSearch, fields.title, fields.author]);

  const embedded: Preview | null = hasEmbeddedCover
    ? { key: 'embedded', url: api.stagedCoverPreviewUrl(tempId, 'embedded') }
    : null;
  const current: Preview | null = picked
    ? picked.kind === 'preview'
      ? picked
      : null
    : (embedded ?? found);

  const needsDesigned = !!tempId && (picked?.kind === 'designed' || (!picked && !current));
  const designedUrl = api.stagedDesignedPreviewUrl(tempId, fields);
  /* The first request and a Try again go at once; field edits are debounced. */
  const requestedAttempt = useRef<number | null>(null);
  useEffect(() => {
    if (!needsDesigned) return;
    let stale = false;
    const timer = setTimeout(
      () => {
        requestedAttempt.current = attempt;
        void api.probeStagedPreview(designedUrl).then((result) => {
          if (stale) return;
          if (result.ok) setDesigned({ url: designedUrl, status: 'ok' });
          else if (result.status === 410) expired.current?.(EXPIRED_MESSAGE);
          else if (result.code === 'cover_fonts_pending')
            setDesigned({ url: designedUrl, status: 'fonts-pending', script: result.script });
          else setDesigned({ url: designedUrl, status: 'unavailable' });
        });
      },
      requestedAttempt.current === attempt ? SEARCH_DEBOUNCE_MS : 0,
    );
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [needsDesigned, designedUrl, attempt]);

  const confirmCover: ConfirmCover =
    picked?.kind === 'designed'
      ? { kind: 'designed' }
      : current
        ? {
            kind: 'preview',
            choiceKey: current.key,
            ...(current.framing ? { framing: current.framing } : {}),
          }
        : { kind: 'auto' };

  const searching = wantsSearch && !found && (lookingUp || queue.length > 0);
  const provenance: CoverProvenance = current
    ? provenanceOf(current.key)
    : searching
      ? 'searching'
      : 'designed';

  return {
    previewUrl: current?.url ?? (designed?.status === 'ok' ? designed.url : ''),
    provenance,
    confirmCover,
    pick(choice: CoverPickerChoice): void {
      if (choice.cover?.kind === 'designed') setPicked({ kind: 'designed' });
      else if (choice.cover && choice.coverImageUrl)
        setPicked({
          kind: 'preview',
          key: choice.cover.choiceKey,
          url: choice.coverImageUrl,
          framing: choice.cover.framing,
        });
    },
    /** Ask for the chosen preview again, so the server caches its bytes anew. */
    async repreview(): Promise<void> {
      if (current) await api.probeStagedPreview(current.url);
    },
    framing: current?.framing,
    /** Why there is no image to show, when nothing else covers for it. */
    designedProblem: !current && designed && designed.status !== 'ok' ? designed : null,
    retryDesigned: () => setAttempt((n) => n + 1),
    onDesignedError: () => {
      if (!current) setDesigned({ url: designedUrl, status: 'unavailable' });
    },
    /** The candidate being loaded out of sight; it becomes the default. */
    pendingCandidateUrl: wantsSearch ? queue[0]?.url : undefined,
    onCandidateLoad: () => {
      if (!queue[0]) return;
      setFound(queue[0]);
      setQueue([]);
    },
    onCandidateError: () => {
      if (queue.length === 1) setFound(null);
      setQueue(queue.slice(1));
    },
  };
}

const PROVENANCE_LINE: Record<CoverProvenance, string> = {
  epub: 'From your EPUB',
  openlibrary: 'Found on OpenLibrary',
  apple: 'Found on Apple Books',
  google: 'Found on Google Books',
  designed: 'Designed cover',
  upload: 'Your upload',
  searching: 'Still looking…',
};

const TOUCH_TARGET = 'min-h-[44px] min-w-[44px] fine-pointer:min-h-0 fine-pointer:min-w-0';

export function ConfirmCoverTile({
  choice,
  gradient,
  disabled,
  onChange,
}: {
  choice: ReturnType<typeof useStagedCoverChoice>;
  gradient: [string, string];
  disabled: boolean;
  onChange: () => void;
}) {
  const problem = choice.designedProblem;
  return (
    <div
      data-testid="confirm-cover-tile"
      className="w-40 shrink-0 self-center sm:self-start flex flex-col items-center gap-2 text-center"
    >
      <div
        className="relative w-40 aspect-square rounded-2xl overflow-hidden border border-ink/10 grid place-items-center"
        style={{ background: `linear-gradient(135deg, ${gradient[0]}, ${gradient[1]})` }}
      >
        {problem ? (
          <p className="px-3 text-xs font-medium text-white">
            {problem.status === 'fonts-pending'
              ? `${problem.script === 'cjk-jp' ? 'Japanese' : 'Chinese'} cover fonts are still downloading. Try again in a minute.`
              : 'No cover yet'}
          </p>
        ) : (
          <IconImage className="w-8 h-8 text-white/40" />
        )}
        {!problem && choice.previewUrl && (
          <img
            data-testid="confirm-cover-image"
            src={safeImageSrc(choice.previewUrl)}
            alt="Book cover"
            className="absolute inset-0 w-full h-full object-cover"
            style={choice.framing ? computeCoverStyle(choice.framing) : undefined}
            onError={choice.onDesignedError}
          />
        )}
        {choice.pendingCandidateUrl && (
          <img
            key={choice.pendingCandidateUrl}
            data-testid="confirm-cover-candidate"
            src={safeImageSrc(choice.pendingCandidateUrl)}
            alt=""
            className="hidden"
            onLoad={choice.onCandidateLoad}
            onError={choice.onCandidateError}
          />
        )}
      </div>
      {problem?.status === 'fonts-pending' && (
        <button
          type="button"
          onClick={choice.retryDesigned}
          disabled={disabled}
          className={`${TOUCH_TARGET} text-xs font-semibold text-magenta underline disabled:opacity-50`}
        >
          Try again
        </button>
      )}
      <button
        type="button"
        onClick={onChange}
        disabled={disabled}
        className={`${TOUCH_TARGET} px-4 py-1.5 rounded-full border border-ink/15 bg-white text-xs font-semibold text-ink hover:bg-ink/4 disabled:opacity-50`}
      >
        Change
      </button>
      {(!problem || choice.provenance === 'searching') && (
        <p className="text-[11px] text-ink/55">{PROVENANCE_LINE[choice.provenance]}</p>
      )}
    </div>
  );
}

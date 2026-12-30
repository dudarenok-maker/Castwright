/* Single row of the export queue, extracted from views/listen.tsx so the
   Export modal can reuse the exact same visual treatment as the rail.

   Renders an `ExportQueueItem`. Live `BookExportJob`s coming back from
   the server are mapped into this shape via `bookExportJobToQueueItem`
   in src/lib/export-queue-adapter.ts so the row stays decoupled from
   the wire format. */

import {
  IconCheckCircle,
  IconSpinner,
  IconWarning,
  IconClock,
  IconCopy,
  IconDownload,
  IconRefresh,
  IconTrash,
} from '../lib/icons';
import type { ExportQueueItem } from '../lib/types';

interface Props {
  item: ExportQueueItem;
  onDownload?: (item: ExportQueueItem) => void;
  onCopyLink?: (item: ExportQueueItem) => void;
  onRetry?: (item: ExportQueueItem) => void;
  onRemove?: (item: ExportQueueItem) => void;
}

export function ExportQueueRow({ item, onDownload, onCopyLink, onRetry, onRemove }: Props) {
  const formatBadge = (
    {
      m4b: { color: '#A43C6C', label: 'M4B' },
      m4a: { color: '#F79A83', label: 'M4A', ink: 'text-on-peach' },
      mp3: { color: '#6B6663', label: 'MP3' },
      zip: { color: '#7C5C8C', label: 'ZIP' },
      link: { color: '#3C194F', label: 'URL' },
    } as Record<string, { color: string; label: string; ink?: string }>
  )[item.format] || { color: '#6B6663', label: item.format.toUpperCase() };

  const statusUI = {
    done: (
      <span className="inline-flex items-center gap-1.5 text-emerald-700">
        <IconCheckCircle className="w-3.5 h-3.5" /> Done
      </span>
    ),
    in_progress: (
      <span className="inline-flex items-center gap-1.5 text-magenta">
        <IconSpinner className="w-3.5 h-3.5" /> Running…
      </span>
    ),
    cancelling: (
      <span className="inline-flex items-center gap-1.5 text-ink/60">
        <IconSpinner className="w-3.5 h-3.5" /> Cancelling…
      </span>
    ),
    failed: (
      <span className="inline-flex items-center gap-1.5 text-rose-700">
        <IconWarning className="w-3.5 h-3.5" /> Failed
      </span>
    ),
  }[item.status];

  /* Buttons are enabled only when the parent wired a handler. The export
     modal wires onDownload, onRetry and onRemove for the active job (no
     Copy link); the Listen rail wires onDownload, onCopyLink, onRemove and
     onRetry. Remove is drawn only on a done or failed row. */
  const touchClass =
    'inline-grid place-items-center min-h-[44px] min-w-[44px] fine-pointer:min-h-0 fine-pointer:min-w-0';
  const interactiveClass = `${touchClass} p-1.5 rounded-full text-ink/60 hover:text-ink hover:bg-ink/4`;
  const disabledClass = `${touchClass} p-1.5 rounded-full text-ink/30 cursor-not-allowed`;

  /* The row is a size container and lays itself out against ITS width, not the
     viewport's (#6016): the six-column grid needs 664px of fixed tracks plus
     120px for the title, and the export modal's job card is never wider than
     624px at any viewport. A container query cannot style its own container,
     hence the outer wrapper. */
  return (
    <div className="@container">
      <div className="relative grid grid-cols-[44px_1fr] @[784px]:grid-cols-[44px_1fr_120px_120px_140px_120px] items-start @[784px]:items-center gap-x-4 gap-y-1 @[784px]:gap-4 px-5 py-3 @[784px]:py-3.5 text-sm hover:bg-ink/2 transition-colors">
        <span
          className={`w-10 h-10 rounded-xl grid place-items-center ${formatBadge.ink ?? 'text-white'} font-bold text-[10px] tracking-wider`}
          style={{ background: formatBadge.color }}
        >
          {formatBadge.label}
        </span>
        <span className="min-w-0 col-start-2 @[784px]:col-start-auto">
          <span className="block font-semibold text-ink truncate">{item.filename}</span>
          {item.errorReason ? (
            <span className="block text-[11px] text-rose-700 whitespace-normal break-words @[784px]:truncate mt-0.5">
              {item.errorReason}
            </span>
          ) : item.warning ? (
            <span className="block text-[11px] text-amber-700 whitespace-normal break-words @[784px]:truncate mt-0.5">
              {item.warning}
            </span>
          ) : (
            <span className="block text-[11px] text-ink/60 truncate mt-0.5">
              {item.destination}
            </span>
          )}
          {/* Stacked, the bar is pinned in the row's bottom padding, inset clear of the card's
              rounded corners (40px modal, 56px rail), so a running row is no taller than a done
              one (#6016 passes 3-4); from @[784px] it is in flow again. */}
          {item.status === 'in_progress' && (
            <div className="absolute inset-x-8 bottom-1.5 h-1 rounded-full bg-ink/6 overflow-hidden @[784px]:relative @[784px]:inset-x-auto @[784px]:bottom-auto @[784px]:mt-1.5 @[784px]:max-w-[280px]">
              <div
                className="h-full rounded-full bg-gradient-progress pulse-bar"
                style={{ width: `${(item.progress || 0) * 100}%` }}
              >
                <div className="absolute inset-0 stripe-travel" />
              </div>
            </div>
          )}
        </span>
        {/* Stacked, size, time, status and actions share one wrapping line under the
            title (#6016, owner ruling: about 100-110px a row so the modal body keeps
            room on a landscape phone); from @[784px] the wrapper dissolves and its
            four children are grid cells again. */}
        <span className="col-start-2 flex flex-wrap items-center gap-x-3 gap-y-0.5 @[784px]:contents">
          <span className="text-xs tabular-nums text-ink/60">{item.size}</span>
          <span className="text-xs text-ink/60 inline-flex items-center gap-1.5">
            <IconClock className="w-3 h-3" />
            {item.timestamp}
          </span>
          <span className="text-xs">{statusUI}</span>
          <span className="flex flex-wrap items-center justify-start @[784px]:justify-end gap-1 ml-auto @[784px]:ml-0">
            {item.status === 'done' &&
              (item.url ? (
                onCopyLink ? (
                  <button
                    onClick={() => onCopyLink(item)}
                    title="Copy link"
                    className={interactiveClass}
                  >
                    <IconCopy className="w-4 h-4" />
                  </button>
                ) : (
                  <button disabled title="Copy link — coming soon" className={disabledClass}>
                    <IconCopy className="w-4 h-4" />
                  </button>
                )
              ) : onDownload ? (
                <button
                  onClick={() => onDownload(item)}
                  title="Download"
                  className={interactiveClass}
                >
                  <IconDownload className="w-4 h-4" />
                </button>
              ) : (
                <button disabled title="Download — coming soon" className={disabledClass}>
                  <IconDownload className="w-4 h-4" />
                </button>
              ))}
            {item.status === 'failed' &&
              (onRetry ? (
                <button onClick={() => onRetry(item)} title="Retry" className={interactiveClass}>
                  <IconRefresh className="w-4 h-4" />
                </button>
              ) : (
                <button disabled title="Retry — coming soon" className={disabledClass}>
                  <IconRefresh className="w-4 h-4" />
                </button>
              ))}
            {/* Remove only hides the row (no DELETE), so on a running build it would leave
                the job working with nothing on screen: it shows on finished or failed rows
                only. A running build is stopped from the export modal's footer Cancel, which
                acts only on the job that modal started (reopening it resets its active job);
                the Listen rail has no Cancel (#6068). */}
            {(item.status === 'done' || item.status === 'failed') &&
              (onRemove ? (
                <button onClick={() => onRemove(item)} title="Remove" className={interactiveClass}>
                  <IconTrash className="w-4 h-4" />
                </button>
              ) : (
                <button disabled title="Remove — coming soon" className={disabledClass}>
                  <IconTrash className="w-4 h-4" />
                </button>
              ))}
          </span>
        </span>
      </div>
    </div>
  );
}

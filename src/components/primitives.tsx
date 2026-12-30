import { useId, useState, type ReactNode } from 'react';
import { CHAR_COLORS, shade } from '../lib/colors';
import { IconArrow, IconCheck, IconLink, IconPlay, IconSparkle, IconSpinner } from '../lib/icons';
import type { CharColor, Voice } from '../lib/types';

type ButtonVariant = 'dark' | 'ghost' | 'danger' | 'peach';
type ButtonSize = 'sm' | 'md';

interface PrimaryButtonProps {
  children: ReactNode;
  variant?: ButtonVariant;
  onClick?: () => void;
  icon?: boolean;
  size?: ButtonSize;
  disabled?: boolean;
  /** Looks and announces as disabled (aria-disabled) but stays focusable and
      hoverable so `title` can explain why; the call site ignores the click. */
  softDisabled?: boolean;
  title?: string;
  /** Extra classes for a call site that needs more than the default box
      (e.g. a 44px touch floor). Omitted, the button is unchanged. */
  className?: string;
}
export function PrimaryButton({
  children,
  variant = 'dark',
  onClick,
  icon = true,
  size = 'md',
  disabled = false,
  softDisabled = false,
  title,
  className = '',
}: PrimaryButtonProps) {
  const styles: Record<ButtonVariant, string> = {
    dark: 'bg-ink text-canvas hover:bg-ink-soft',
    ghost: 'bg-transparent text-ink border border-ink/15 hover:bg-ink/5',
    danger: 'bg-magenta text-canvas hover:opacity-90',
    peach: 'bg-peach text-on-peach hover:bg-peach/90',
  };
  const sizing = size === 'sm' ? 'pl-3.5 pr-1 py-1 text-xs' : 'pl-5 pr-1.5 py-1.5 text-sm';
  const dot = size === 'sm' ? 'w-5 h-5' : 'w-7 h-7';
  const disabledCls = disabled
    ? 'opacity-50 cursor-not-allowed pointer-events-none'
    : softDisabled
      ? 'opacity-50 cursor-not-allowed'
      : '';
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      aria-disabled={disabled || softDisabled}
      title={title}
      className={`inline-flex items-center gap-2 rounded-full font-medium transition-colors ${sizing} ${styles[variant]} ${disabledCls}${className ? ` ${className}` : ''}`}
    >
      <span>{children}</span>
      {icon && (
        <span className={`grid place-items-center rounded-full bg-white/15 ${dot}`}>
          <IconArrow className="w-3.5 h-3.5" />
        </span>
      )}
    </button>
  );
}

type CheckboxAccent = 'magenta' | 'peach' | 'ink';

const CHECKBOX_ACCENT_CLASSES: Record<CheckboxAccent, { checked: string; unchecked: string; mark: string }> = {
  magenta: {
    checked: 'border-magenta bg-magenta',
    mark: 'text-canvas',
    unchecked: 'border-ink/25 peer-hover:border-magenta/50 peer-focus-visible:ring-magenta/30',
  },
  peach: {
    checked: 'border-peach bg-peach',
    mark: 'text-on-peach',
    unchecked: 'border-ink/25 peer-hover:border-peach/50 peer-focus-visible:ring-peach/30',
  },
  ink: {
    checked: 'border-ink bg-ink',
    mark: 'text-canvas',
    unchecked: 'border-ink/25 peer-hover:border-ink/50 peer-focus-visible:ring-ink/30',
  },
};

interface CheckboxProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: ReactNode;
  labelClassName?: string;
  description?: ReactNode;
  disabled?: boolean;
  id?: string;
  className?: string;
  accent?: CheckboxAccent;
  'data-testid'?: string;
  'aria-label'?: string;
  /** Associates the input with an external error/status message that
      isn't this component's own `description` (#2209) — merged with the
      internal `description` id, if both are present, rather than one
      silently winning. */
  'aria-describedby'?: string;
  'aria-invalid'?: boolean;
}
/* On-brand replacement for a native <input type="checkbox">, which renders
   with the OS/browser's default accent color (usually blue) since this repo
   has no @tailwindcss/forms plugin to restyle it. The native input stays in
   the DOM (opacity-0, full-size) so keyboard nav, click-to-toggle-via-label,
   and getByRole('checkbox') in tests all keep working unchanged.

   Only wraps itself in a <label> when it owns visible `label` text — a
   caller that needs the checkbox bare (embedded in its own wrapping <label>
   or row, e.g. a list row where clicking anywhere toggles it) gets just the
   box, so the two never nest (nested <label> is invalid HTML). */
export function Checkbox({
  checked,
  onChange,
  label,
  labelClassName,
  description,
  disabled = false,
  id,
  className = '',
  accent = 'magenta',
  'data-testid': testId,
  'aria-label': ariaLabel,
  'aria-describedby': externalDescribedBy,
  'aria-invalid': invalid,
}: CheckboxProps) {
  const generatedId = useId();
  const inputId = id ?? generatedId;
  const descId = description ? `${inputId}-description` : undefined;
  const describedBy = [descId, externalDescribedBy].filter(Boolean).join(' ') || undefined;
  const accentClasses = CHECKBOX_ACCENT_CLASSES[accent];

  const box = (
    <span className="relative mt-0.5 inline-flex h-5 w-5 shrink-0">
      <input
        id={inputId}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => !disabled && onChange(e.target.checked)}
        aria-label={ariaLabel}
        aria-describedby={describedBy}
        aria-invalid={invalid || undefined}
        data-testid={testId}
        className="peer absolute inset-0 h-5 w-5 cursor-pointer opacity-0 disabled:cursor-not-allowed"
      />
      <span
        aria-hidden="true"
        className={`pointer-events-none grid h-5 w-5 place-items-center rounded border-2 transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-canvas ${
          checked ? accentClasses.checked : accentClasses.unchecked
        }`}
      >
        {checked && <IconCheck className={`h-3.5 w-3.5 ${accentClasses.mark}`} strokeWidth={3} />}
      </span>
    </span>
  );

  return (
    <div className={`flex flex-col gap-0.5 ${disabled ? 'opacity-50' : ''} ${className}`}>
      {label ? (
        <label
          htmlFor={inputId}
          className={`flex items-start gap-3 select-none min-h-[44px] fine-pointer:min-h-0 ${
            disabled ? 'cursor-not-allowed' : 'cursor-pointer'
          }`}
        >
          {box}
          <span className={labelClassName ?? 'text-sm text-ink'}>{label}</span>
        </label>
      ) : (
        box
      )}
      {description && (
        <span id={descId} className="pl-8 text-[11px] text-ink/60">
          {description}
        </span>
      )}
    </div>
  );
}

export function SectionLabel({ children }: { children: ReactNode }) {
  return (
    <span className="inline-block px-3 py-1 rounded-full border border-ink/10 text-xs font-medium text-ink/80 bg-white">
      {children}
    </span>
  );
}

interface MixedHeadingProps {
  regular: ReactNode;
  bold?: ReactNode;
  level?: 'h1' | 'h2' | 'h3';
  className?: string;
}
export function MixedHeading({ regular, bold, level = 'h2', className = '' }: MixedHeadingProps) {
  const sizing = level === 'h1' ? 'text-3xl md:text-4xl lg:text-5xl' : 'text-2xl md:text-3xl';
  const Tag = level;
  return (
    <Tag className={`${sizing} font-medium leading-[1.1] tracking-tight text-ink ${className}`}>
      {regular} {bold && <span className="font-bold">{bold}</span>}
    </Tag>
  );
}

interface AvatarProps {
  name: string;
  color?: CharColor;
  size?: number;
}
export function Avatar({ name, color = 'narrator', size = 36 }: AvatarProps) {
  const initials = name
    .split(' ')
    .map((s) => s[0])
    .slice(0, 2)
    .join('')
    .toUpperCase();
  const c = CHAR_COLORS[color] ?? CHAR_COLORS.narrator;
  return (
    <div
      className="rounded-full grid place-items-center text-white font-semibold shrink-0"
      style={{
        width: size,
        height: size,
        background: `linear-gradient(135deg, ${c.hex}, ${shade(c.hex, -25)})`,
        fontSize: size * 0.36,
      }}
    >
      {initials}
    </div>
  );
}

export function ColorDot({ color, size = 10 }: { color?: CharColor; size?: number }) {
  const c = CHAR_COLORS[color ?? 'narrator'] ?? CHAR_COLORS.narrator;
  return (
    <span
      className="inline-block rounded-full shrink-0"
      style={{ width: size, height: size, background: c.hex }}
    />
  );
}

interface VoiceSwatchProps {
  voice?: Voice | null;
  size?: 'sm' | 'md' | 'lg';
  selected?: boolean;
  showLabel?: boolean;
  onSelect?: (id?: string) => void;
  /* Sample is being generated for this swatch. Forces the play overlay
     visible with a spinner in place of the play icon so the user gets
     immediate feedback after clicking — same affordance as the row-level
     "Generating…" pill, but on the swatch itself for parity wherever this
     primitive renders. Pointer events are suppressed so the busy state
     can't fire a second concurrent request. */
  loading?: boolean;
}
export function VoiceSwatch({
  voice,
  size = 'md',
  selected = false,
  showLabel = true,
  onSelect,
  loading = false,
}: VoiceSwatchProps) {
  const [hovered, setHovered] = useState(false);
  const dim = { sm: 36, md: 64, lg: 96 }[size];
  const ringSize = dim + 10;
  const [from, to] = voice?.gradient ?? ['#A43C6C', '#3C194F'];
  const overlayVisible = loading || hovered;
  const accessibleLabel = onSelect
    ? loading
      ? `Generating sample for ${voice?.character ?? 'voice'}`
      : `Play sample for ${voice?.character ?? 'voice'}`
    : `${voice?.character ?? 'Voice'} voice`;
  const orb = (
    <>
        <span
          className={`absolute inset-0 rounded-full transition-opacity ring-peach-2 ${selected ? 'opacity-100' : 'opacity-0'}`}
        />
        <span
          className="rounded-full shadow-[0_8px_24px_rgba(15,14,13,0.12)] relative overflow-hidden"
          style={{
            width: dim,
            height: dim,
            background: `radial-gradient(circle at 30% 30%, ${from}, ${to})`,
          }}
        >
          <svg viewBox="0 0 100 100" className="absolute inset-0 w-full h-full opacity-40">
            <circle
              cx="50"
              cy="50"
              r="44"
              fill="none"
              stroke="white"
              strokeWidth="1"
              strokeDasharray="2 4"
            />
          </svg>
          {onSelect && (
            <span
              className={`absolute inset-0 grid place-items-center bg-black/35 transition-opacity ${overlayVisible ? 'opacity-100' : 'opacity-0'}`}
            >
              {loading ? (
                <IconSpinner className="w-5 h-5 text-white" />
              ) : (
                <IconPlay className="w-5 h-5 text-white" />
              )}
            </span>
          )}
        </span>
    </>
  );
  return (
    <div className="inline-flex flex-col items-start">
      {onSelect ? (
        <button
          type="button"
          onClick={() => onSelect(voice?.id)}
          disabled={loading}
          aria-busy={loading || undefined}
          aria-label={accessibleLabel}
          onMouseEnter={() => setHovered(true)}
          onMouseLeave={() => setHovered(false)}
          className={`relative inline-grid place-items-center transition-transform hover:scale-[1.02] ${loading ? 'cursor-wait' : ''}`}
          style={{ width: ringSize, height: ringSize }}
        >
          {orb}
        </button>
      ) : (
        /* #4031 (Task 12) — no action: a labelled image, never a focusable no-op button. */
        <span
          role="img"
          aria-label={accessibleLabel}
          className="relative inline-grid place-items-center"
          style={{ width: ringSize, height: ringSize }}
        >
          {orb}
        </span>
      )}
      {showLabel && voice && (
        <div className="mt-2">
          <p className="text-sm font-semibold text-ink leading-tight">{voice.character}</p>
        </div>
      )}
    </div>
  );
}

type PillColor = 'neutral' | 'success' | 'warning' | 'danger' | 'peach' | 'library';
export function Pill({ children, color = 'neutral' }: { children: ReactNode; color?: PillColor }) {
  const map: Record<PillColor, string> = {
    neutral: 'bg-ink/4 text-ink/70 border-ink/10',
    success: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    warning: 'bg-amber-50 text-amber-700 border-amber-200',
    danger: 'bg-rose-50 text-rose-700 border-rose-200',
    peach: 'bg-peach/15 text-magenta border-peach/30',
    library: 'bg-purple-deep/6 text-purple-deep border-purple-deep/15',
  };
  return (
    <span
      className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium border ${map[color]}`}
    >
      {children}
    </span>
  );
}

/* Small provenance badge — sits beside the lifecycle status pill (the "tag")
   to mark a character whose voice was carried from a prior book in the
   series. Orthogonal to the lifecycle state (Designed/Generated/Tuned/Locked)
   so both can show at once. Deliberately lighter-weight than `Pill` (smaller
   text, no border) so it reads as a secondary marker, not a second tag. */
export function CarriedBadge() {
  return (
    <span
      data-testid="reused-badge"
      title="Voice carried from a prior book in this series"
      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium text-purple-deep/70 bg-purple-deep/4"
    >
      <IconLink className="w-2.5 h-2.5" />
      Carried
    </span>
  );
}

/* fs-25 — additive capability marker shown under a Qwen character's voice
   label when it has ≥1 designed emotion variant. Composes with (never
   replaces) the lifecycle pill + Reused badge. */
export function VariantsBadge({ count }: { count: number }) {
  return (
    <span
      data-testid="variants-badge"
      title={`${count} emotion ${count === 1 ? 'variant' : 'variants'} designed`}
      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium text-magenta/80 bg-magenta/5"
    >
      <IconSparkle className="w-2.5 h-2.5" />
      {count > 1 ? `Variants · ${count}` : 'Variants'}
    </span>
  );
}

/* fe-34 — warning sibling of VariantsBadge: shown on a designed Qwen voice card
   when the character speaks in-use emotions that have no designed variant yet
   (count from `missingVariantCountByVoiceId`). Mirrors the cast view's amber
   "N tags need a variant" row badge so both surfaces signal the same gap. */
export function NeedsVariantsBadge({ count }: { count: number }) {
  return (
    <span
      data-testid="needs-variants-badge"
      title={`${count} in-use ${count === 1 ? 'emotion' : 'emotions'} still ${count === 1 ? 'needs' : 'need'} a designed variant`}
      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium text-amber-700 bg-amber-500/10"
    >
      <IconSparkle className="w-2.5 h-2.5" />
      Needs · {count}
    </span>
  );
}

/* Coming-soon affordance for still-mocked sections (listener-app cards,
   download tiles, export-queue rows). Sits in the title row of each card
   and pairs with disabled action buttons so smoke passes can't mistake demo
   UI for shipped behaviour. */
export function ComingSoonBadge({ label = 'Soon' }: { label?: string }) {
  return (
    <span
      data-testid="coming-soon-badge"
      className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-peach/20 text-magenta border border-peach/40"
    >
      {label}
    </span>
  );
}

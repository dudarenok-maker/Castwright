/* Pair-a-device modal (plan 188, app-2 web half).

   The Castwright Companion app pairs to this server over LAN HTTPS by reading a
   QR that carries a compact CWP1 payload — the host:port, a short pairing code,
   and a fingerprint tag. The server issues a session at POST /api/pair/session;
   a 409 means pairing isn't available yet (not LAN HTTPS / no cert / no token),
   in which case we show instructions rather than a useless QR. */

import { useEffect, useRef, useState } from 'react';

import { api, ApiError } from '../lib/api';
import { useAppInfo } from '../lib/use-app-info';
import { IconClose, IconCopy, IconQrCode, IconShield, IconCheck } from '../lib/icons';
import type { PairSessionInfo } from '../lib/types';
import { PairingQr } from '../components/pairing/pairing-qr';

interface PairDeviceModalProps {
  open: boolean;
  onClose: () => void;
}

export function PairDeviceModal({ open, onClose }: PairDeviceModalProps) {
  const [info, setInfo] = useState<PairSessionInfo | null>(null);
  const [status, setStatus] = useState<
    'naming' | 'loading' | 'ready' | 'unavailable' | 'error' | 'restricted'
  >('naming');
  // #2278 review Finding 2 — the server's own 403 message (pairingOriginHint()
  // on the server, already port-correct), rendered verbatim in the
  // 'restricted' state below instead of this modal's own hardcoded
  // https://localhost:8443 copy. Falls back to generic wording (no address
  // promised) when the 403 body wasn't genuine JSON `{error}` prose — an
  // HTML 403 from an interposed proxy or the :443 forwarder, say — see
  // ApiError.fromServer and the catch below (round 3, Finding 1).
  const [restrictedMessage, setRestrictedMessage] = useState('');
  /* The server's 409 reason: 'not-lan-https', 'no-lan-url' or 'no-ca'. */
  const [unavailableReason, setUnavailableReason] = useState('');
  const [label, setLabel] = useState('');
  /* Bumped on every open and every generate(); an in-flight createPairSession
     whose token no longer matches is stale (the modal was reopened or the user
     re-generated) and must not resolve onto the current state. */
  const reqToken = useRef(0);

  /* Name-first: the user labels the device before we mint a session, so the
     admin LAN-access list reads sensibly instead of "Device". Reset to the
     naming step each time the modal opens — sessions are short-lived, don't
     cache across opens. */
  useEffect(() => {
    if (!open) return;
    reqToken.current += 1; // invalidate any generate() still in flight from a prior open
    setStatus('naming');
    setInfo(null);
    setLabel('');
  }, [open]);

  /* Mint (or re-mint) a pairing session for the current label. The desktop
     label travels to the admin list via the session; the phone only reads the
     code from the QR. */
  const generate = () => {
    const token = ++reqToken.current;
    setStatus('loading');
    api
      .createPairSession(label)
      .then((r) => {
        if (reqToken.current !== token) return;
        setInfo(r);
        setStatus('ready');
      })
      .catch((e: unknown) => {
        if (reqToken.current !== token) return;
        const code = e instanceof ApiError ? e.status : undefined;
        const msg = e instanceof Error ? e.message : '';
        // #2278 review round 3, Finding 2 — a real ApiError already carries
        // its status; consult the /\bNNN\b/ regex fallback only when `code`
        // is undefined (e is a plain Error, e.g. from an older test/caller).
        // Once the message can be arbitrary server prose (pairingOriginHint()
        // now embeds the bound port), a live `code` and a regex hit on that
        // same prose's digits can disagree — e.g. LAN_HTTPS_PORT=409 would
        // make `/\b409\b/.test(msg)` true on a genuine 403's message.
        const is409 = code !== undefined ? code === 409 : /\b409\b/.test(msg);
        const is403 = code !== undefined ? code === 403 : /\b403\b/.test(msg);
        if (is409) {
          setUnavailableReason(msg);
          setStatus('unavailable');
        } else if (is403) {
          // #2278 review round 3, Finding 1 — only trust the server's own
          // message when apiErrorFromResponse actually parsed a JSON
          // `{error}` body (ApiError.fromServer); otherwise it's the
          // synthetic "pair session failed (403)" developer string, which
          // must not become the entire restricted panel.
          const fromServer = e instanceof ApiError && e.fromServer;
          setRestrictedMessage(
            fromServer ? msg : 'Pairing can only be started from the computer running Castwright.',
          );
          setStatus('restricted');
        } else {
          setStatus('error');
        }
      });
  };

  if (!open) return null;

  return (
    <>
      <div onClick={onClose} className="fixed inset-0 bg-ink/40 z-50 fade-in" data-testid="pair-device-backdrop" />
      <div className="fixed inset-0 z-50 grid place-items-center p-6 pointer-events-none">
        <div
          data-testid="pair-device-modal"
          role="dialog"
          aria-modal="true"
          aria-label="Pair a device"
          className="bg-white rounded-3xl shadow-float w-full max-w-md pointer-events-auto fade-in overflow-hidden max-h-[90vh] overflow-y-auto scrollbar-thin"
        >
          <div className="px-6 py-4 border-b border-ink/10 flex items-center gap-3">
            <span className="w-9 h-9 rounded-full bg-peach/15 grid place-items-center text-magenta">
              <IconQrCode className="w-4 h-4" />
            </span>
            <div className="flex-1 min-w-0">
              <p className="text-[10px] uppercase tracking-widest text-ink/60 font-semibold">
                Castwright Companion
              </p>
              <h3 className="text-base font-bold text-ink truncate">Pair a device</h3>
            </div>
            <button
              onClick={onClose}
              className="p-2 rounded-full hover:bg-ink/5 text-ink/60 min-h-[44px] min-w-[44px] grid place-items-center"
              aria-label="Close"
            >
              <IconClose className="w-4 h-4" />
            </button>
          </div>

          <div className="px-6 py-5 text-sm text-ink/75 leading-relaxed">
            {status === 'naming' && (
              <form
                data-testid="pair-device-naming"
                onSubmit={(e) => {
                  e.preventDefault();
                  generate();
                }}
                className="space-y-3"
              >
                <p>
                  Name this device so you can recognise it later under{' '}
                  <strong>LAN access</strong> — then generate a code and scan it from the
                  Castwright Companion app.
                </p>
                <input
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  placeholder="e.g. Anna's phone"
                  aria-label="Device name"
                  className="w-full px-4 py-2.5 rounded-full border border-ink/15 bg-white text-sm text-ink min-h-[44px] fine-pointer:min-h-0"
                />
                <button
                  type="submit"
                  className="w-full px-4 py-2.5 rounded-full bg-ink text-canvas text-sm font-semibold min-h-[44px] fine-pointer:min-h-0"
                >
                  Generate pairing code
                </button>
              </form>
            )}

            {status === 'restricted' && (
              <div data-testid="pair-device-restricted" className="space-y-3">
                <p>{restrictedMessage}</p>
                <button
                  type="button"
                  onClick={() => setStatus('naming')}
                  className="px-4 py-2 rounded-full border border-ink/15 text-sm text-ink/70 hover:bg-ink/5 min-h-[44px] fine-pointer:min-h-0"
                >
                  Back
                </button>
              </div>
            )}

            {status === 'loading' && (
              <p data-testid="pair-device-loading" className="text-center py-8 text-ink/60">
                Loading pairing details…
              </p>
            )}

            {status === 'error' && (
              <p data-testid="pair-device-error" className="text-center py-8 text-ink/60">
                Couldn't load pairing details. Make sure the server is running and try again.
              </p>
            )}

            {status === 'unavailable' && <UnavailablePanel reason={unavailableReason} />}

            {status === 'ready' && info && (
              <div className="space-y-4">
                <p>
                  In the app, tap <strong>Pair a device → Scan QR</strong> and point the camera here.
                  Your phone must be on the same Wi‑Fi.
                </p>
                <PairingQr payload={info.qrPayload} expiresAt={info.expiresAt} onRegenerate={generate} />
                <details className="rounded-xl border border-ink/10 bg-ink/[0.02]">
                  <summary className="px-4 py-3 cursor-pointer text-ink/70 font-medium select-none">
                    Or enter these manually
                  </summary>
                  <div className="px-4 pb-4 space-y-3">
                    <CopyRow label="Server" value={info.hostPort} mono />
                    <CopyRow label="Pairing code" value={info.code} mono />
                    <CopyRow label="Fingerprint tag" value={info.fpTag} mono />
                  </div>
                </details>

                <p className="flex items-start gap-2 text-xs text-ink/60">
                  <IconShield className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                  <span>
                    The app verifies the certificate fingerprint before trusting your server — no
                    manual certificate install needed on the phone.
                  </span>
                </p>
              </div>
            )}
          </div>
        </div>
      </div>
    </>
  );
}

/** The 409 panel. A container has no checkout to run npm in, and its entrypoint
    creates the certificate at every start, so there the fix is a restart. Its own
    component so that /api/info is only polled while the panel shows. */
function UnavailablePanel({ reason }: { reason: string }) {
  const { info, error } = useAppInfo();
  // Show nothing until we know which instructions apply.
  if (!info && !error) return <div data-testid="pair-device-unavailable" />;
  if (info?.container) {
    return (
      <div data-testid="pair-device-unavailable" className="space-y-3">
        <p>Pairing isn't ready yet.</p>
        <p>
          {reason === 'no-lan-url'
            ? 'Connect the computer running Castwright to your network, restart the Castwright container, then reopen this.'
            : 'Restart the Castwright container, then reopen this.'}
        </p>
      </div>
    );
  }
  return (
    <div data-testid="pair-device-unavailable" className="space-y-3">
      <p>
        Pairing needs the server running in <strong>LAN HTTPS mode</strong> with a local certificate
        and an access token — that's what lets the app trust and authenticate to your server over
        Wi‑Fi.
      </p>
      <ol className="list-decimal pl-5 space-y-1 text-ink/65">
        <li>
          Run <code className="bg-ink/5 px-1 rounded">npm run install:cert-mobile</code> once to
          create the local certificate.
        </li>
        <li>
          Set <code className="bg-ink/5 px-1 rounded">LAN_AUTH_TOKEN</code> in{' '}
          <code className="bg-ink/5 px-1 rounded">server/.env</code>.
        </li>
        <li>
          Start the server with <code className="bg-ink/5 px-1 rounded">npm run start:lan</code>,
          then reopen this.
        </li>
      </ol>
    </div>
  );
}

/** A labelled value with a copy-to-clipboard button. */
function CopyRow({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  const [copied, setCopied] = useState(false);
  const copiedTimeoutRef = useRef<number | null>(null);

  /* Clean up the copied-confirmation timeout if the row unmounts before it
     fires (mirrors AccountView / ModelSettingsForm's own fix). */
  useEffect(() => {
    return () => {
      if (copiedTimeoutRef.current !== null) {
        clearTimeout(copiedTimeoutRef.current);
      }
    };
  }, []);

  const copy = async () => {
    try {
      await navigator.clipboard?.writeText(value);
      setCopied(true);
      if (copiedTimeoutRef.current !== null) clearTimeout(copiedTimeoutRef.current);
      copiedTimeoutRef.current = window.setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard blocked — the value is still visible to copy by hand */
    }
  };
  return (
    <div>
      <p className="text-[11px] uppercase tracking-wide text-ink/60 font-semibold mb-1">{label}</p>
      <div className="flex items-center gap-2">
        <span
          className={`flex-1 min-w-0 break-all text-xs text-ink/80 ${mono ? 'font-mono' : ''}`}
        >
          {value}
        </span>
        <button
          onClick={copy}
          aria-label={`Copy ${label}`}
          className="p-2 rounded-full hover:bg-ink/5 text-ink/50 shrink-0"
        >
          {copied ? <IconCheck className="w-3.5 h-3.5 text-magenta" /> : <IconCopy className="w-3.5 h-3.5" />}
        </button>
      </div>
    </div>
  );
}

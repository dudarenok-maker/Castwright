/* In-memory ephemeral pairing sessions for the companion QR redesign.

   A session is a single-use, time-boxed `code` that authorises minting ONE
   per-device token, and it is pinned to one redeem endpoint (#4824): a
   `companion` session only via POST /api/pair/redeem, a `browser` session only
   via POST /api/pair/redeem-browser. We deliberately persist nothing:
   a pre-auth secret should never hit disk, and losing pending sessions on a
   restart is harmless (re-open the desktop modal). `now` is injected so the
   store is unit-testable without a clock. */
import { randomBytes } from 'node:crypto';
import { crockfordBase32 } from '../lib/crockford-base32.js';

const TTL_MS = 5 * 60 * 1000; // 5 minutes

/** Fixed at creation by the route that mints the session; decides which redeem
 *  endpoint may consume it, and so which token scope the code can buy. */
export type PairingSessionKind = 'companion' | 'browser';

interface Session {
  kind: PairingSessionKind;
  expiresAt: number;
  consumed: boolean;
  label?: string;
  selfBind?: boolean;
}

const sessions = new Map<string, Session>();

function sweep(now: number): void {
  for (const [code, s] of sessions) {
    if (s.consumed || now > s.expiresAt) sessions.delete(code);
  }
}

export interface NewPairingSession {
  code: string;
  expiresAt: number;
  label?: string;
}

export function createPairingSession(
  kind: PairingSessionKind,
  label?: string,
  now: number = Date.now(),
  bytes = 5,
  selfBind = false,
): NewPairingSession {
  sweep(now);
  const code = crockfordBase32(randomBytes(bytes)); // 5→8 chars (companion), 10→16 chars (browser)
  const expiresAt = now + TTL_MS;
  sessions.set(code, { kind, expiresAt, consumed: false, label, selfBind });
  return { code, expiresAt, label };
}

export type RedeemResult =
  | { ok: true; label?: string; selfBind: boolean }
  | { ok: false; reason: 'unknown' | 'expired' | 'consumed' };

export function redeemPairingSession(
  code: string,
  kind: PairingSessionKind,
  now: number = Date.now(),
): RedeemResult {
  const s = sessions.get(code);
  if (!s) return { ok: false, reason: 'unknown' };
  // Checked before consumed/expired and without touching the session: the wrong
  // endpoint must neither learn that the code exists nor burn it.
  if (s.kind !== kind) return { ok: false, reason: 'unknown' };
  if (s.consumed) return { ok: false, reason: 'consumed' };
  if (now > s.expiresAt) {
    sessions.delete(code);
    return { ok: false, reason: 'expired' };
  }
  s.consumed = true;
  return { ok: true, label: s.label, selfBind: s.selfBind === true };
}

/** Un-consume a just-redeemed session so a failed downstream mint (e.g. the
 *  device store being unreadable) doesn't burn the one-time code. Only
 *  meaningful immediately after `redeemPairingSession` returned `ok: true`
 *  for this exact code -- the caller is responsible for calling it only
 *  from that failure path, not speculatively. A no-op if the session has
 *  since been swept (consumed sessions are only reaped by the next
 *  `createPairingSession` call, so this is safe to call synchronously
 *  right after a same-tick failure). Deliberately does NOT re-run the
 *  redeem/consume step atomically with anything else: the original
 *  `redeemPairingSession` call already closed the single-use race for
 *  every OTHER caller of the same code by consuming it synchronously the
 *  moment it was read; this only widens the window during which the code
 *  remains valid again, back up to its original TTL, for the one caller
 *  who legitimately holds it and hasn't gotten a device yet. */
export function restorePairingSession(code: string): void {
  const s = sessions.get(code);
  if (s) s.consumed = false;
}

export function _resetPairingSessionsForTests(): void {
  sessions.clear();
}

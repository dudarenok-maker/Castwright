/* srv-19 — choose the network interface the server binds to.

   Default dev mode (plain HTTP) binds loopback only (`127.0.0.1`) so the
   unauthenticated API + the `/workspace` static mount (all manuscripts /
   audio / state.json / cast.json) are NOT reachable by other machines on a
   shared/untrusted LAN. The opt-in LAN HTTPS mobile flow is *meant* to be
   reachable, so it keeps binding all interfaces (`0.0.0.0`). Power users can
   restore all-interface plain HTTP with `BIND_HOST=0.0.0.0` (or `HOST=…`).

   See docs/security/2026-05-31-security-review.md findings #1 + #2. */
export function selectBindHost(
  lanHttps: boolean,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (lanHttps) return '0.0.0.0'; // LAN HTTPS flow unchanged — meant to be reachable
  return env.BIND_HOST ?? env.HOST ?? '127.0.0.1'; // default dev mode: loopback only
}

/* The tail of the cert-less boot warning (#433): names the host really bound,
   and only claims phones can't reach a loopback bind. */
export function describeCertlessHttpBind(host: string, port: number): string {
  if (host === 'localhost' || host === '::1' || host.startsWith('127.')) {
    return `on loopback :${port} instead. Phones/tablets can't reach this until certs exist.`;
  }
  if (host === '') return `on all interfaces :${port} instead.`; // Node treats '' as unset
  return `on ${host.includes(':') ? `[${host}]` : host}:${port} instead.`;
}

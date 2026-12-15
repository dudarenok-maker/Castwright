/** Allow only http(s) and same-origin relative paths for <img src>. Covers are
    a server path (/api/books/:id/cover) or a remote http(s) search URL against
    the real backend. In mock mode an upload returns a blob: URL, which this
    rejects (#5965). Returns undefined for anything else (notably javascript:) so
    the caller omits the attribute — React 19 warns on src="" (#5965). */
export function safeImageSrc(url: string | null | undefined): string | undefined {
  if (!url) return undefined;
  if (url.startsWith('/') && !url.startsWith('//')) return url;
  try {
    const u = new URL(url, window.location.origin);
    return u.protocol === 'http:' || u.protocol === 'https:' ? url : undefined;
  } catch {
    return undefined;
  }
}

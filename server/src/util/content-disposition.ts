/* The Content-Disposition of a download named after a book or a chapter (#7075).
   Node throws on a header character outside Latin-1, and a browser may save
   percent escapes in `filename` as they stand. So a name that is not plain ASCII
   goes twice (RFC 6266): an ASCII stand-in in `filename` for old clients, and the
   real name in `filename*`. */

/* Anything but printable ASCII, then the quote, the backslash and a `%XX` that
   a client might decode. */
const NOT_PLAIN = /[^ -~]|["\\]|%(?=[0-9A-Fa-f]{2})/gu;

export function attachmentDisposition(name: string): string {
  const plain = name.replace(NOT_PLAIN, '_') || 'download';
  const value = `attachment; filename="${plain}"`;
  if (plain === name) return value;
  /* encodeURIComponent throws on half of a surrogate pair, and leaves ' ( ) *
     as they are, which RFC 5987 does not allow here. */
  const real = encodeURIComponent(name.replace(/\p{Surrogate}/gu, '\uFFFD')).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${value}; filename*=UTF-8''${real}`;
}

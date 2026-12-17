import { useState } from 'react';

/* The cover a picker just chose, painted until the store catches up (#4013). Any
   change to the store's URL drops it, so a later re-render is not hidden behind
   it. A null `url` means "no cover (gradient)". */
export function useCoverOverride(incomingUrl: string | null) {
  const [override, setOverride] = useState<{ url: string | null } | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [seenUrl, setSeenUrl] = useState(incomingUrl);
  if (seenUrl !== incomingUrl) {
    setSeenUrl(incomingUrl);
    setOverride(null);
    setLoadFailed(false);
  }
  return {
    effectiveCoverUrl: override ? override.url : incomingUrl,
    setCoverOverride: setOverride,
    coverLoadFailed: loadFailed,
    setCoverLoadFailed: setLoadFailed,
  };
}

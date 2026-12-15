/* Pure derivation of the warm-up's visit list (see warm-up.ts). Kept free of
   imports so scripts/tests/marketing-warm-up-targets.test.mjs can load it. */
export interface WarmUpScene {
  id: string;
  hash: string;
  search?: string;
}

/* One URL per view. A view's code is per route, not per book or per query
   string, so the book id is wildcarded and the hash's `?…` dropped from the
   key. The first scene seen for a view supplies the URL. */
export function warmUpTargets(
  scenes: readonly WarmUpScene[],
  baseURL: string,
  onlyScene?: string,
): string[] {
  const targets = new Map<string, string>();
  for (const scene of scenes) {
    if (onlyScene && scene.id !== onlyScene) continue;
    const view = scene.hash.replace(/^#\/books\/[^/]+/, '#/books/*').replace(/\?.*$/, '');
    if (!targets.has(view)) targets.set(view, `${baseURL}/${scene.search ?? ''}${scene.hash}`);
  }
  return [...targets.values()];
}

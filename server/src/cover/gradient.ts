/* #4013 (plan 302) — the gradient a book without artwork is given, and the
   background of its designed cover. A leaf: routes and the workspace scan both
   import it. */

const PALETTE: ReadonlyArray<readonly [string, string]> = [
  ['#3C194F', '#0F0E0D'],
  ['#6B6663', '#1A1A1A'],
  ['#D4A04E', '#7B5A26'],
  ['#A43C6C', '#3C194F'],
  ['#1F3A5F', '#0A1628'],
  ['#5C3A1E', '#2A1810'],
  ['#3E5F4A', '#162820'],
  ['#7A2E3C', '#2A0F14'],
];

export function deterministicGradient(seed: string): [string, string] {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = ((h << 5) - h + seed.charCodeAt(i)) | 0;
  const [from, to] = PALETTE[Math.abs(h) % PALETTE.length];
  return [from, to];
}

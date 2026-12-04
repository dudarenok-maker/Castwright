// Type declarations for resolve-workspace.mjs, so the .mts scripts can import it. Keep in lockstep.

type Env = Readonly<Record<string, string | undefined>>;

export function readBootOverride(sharedPath: string, legacyPath: string, env?: Env): string | null;
export function resolveWorkspaceRoot(opts: {
  serverRoot: string;
  env?: Env;
  home?: string;
  envFilePath?: string;
}): string;

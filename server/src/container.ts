/* ops-2 (#433) -- CASTWRIGHT_CONTAINER is set by the Docker image. It describes how
   the app was packaged, so it is read from the environment and is not a setting. */
export function isContainer(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CASTWRIGHT_CONTAINER === '1';
}

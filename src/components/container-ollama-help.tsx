/* A container can't install Ollama into itself, so this replaces OllamaInstall
   there (plan 307, #433). */
export function ContainerOllamaHelp() {
  const code = (text: string) => <code className="font-mono bg-ink/5 px-1 rounded">{text}</code>;
  return (
    <div
      data-testid="analysis-container-ollama"
      className="rounded-2xl border border-ink/10 bg-white p-4 space-y-2 text-xs text-ink/60 break-words"
    >
      <p className="text-sm font-semibold text-ink">Ollama runs outside this container</p>
      <p>
        To use the bundled one, add {code('COMPOSE_PROFILES=ollama')} to the {code('.env')} file next
        to your compose file, then run {code('docker compose up -d')}.
      </p>
      <p>
        To use another one, set {code('OLLAMA_URL')} in {code('.env')} to its address and run the
        same command. Compose sets this address, so it can’t be changed here.
      </p>
      <p>That command recreates the container, so let any install in progress finish first.</p>
    </div>
  );
}

/* Leaf module (no imports): the token-usage shape a transport reports. Lives apart from
   transport.ts so types.ts (StageCall.onUsage) can import it without an edge to transport.ts,
   which already imports StageCall from types.ts (#2366, plan 298 task 10). */
export interface TransportUsage {
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
}

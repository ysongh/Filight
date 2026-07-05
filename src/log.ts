/**
 * Stderr-only logger. stdout is reserved for the MCP stdio transport and
 * must never receive log output.
 */
export function logWarn(message: string): void {
  console.error(`[filight] warn: ${message}`);
}

export function logInfo(message: string): void {
  console.error(`[filight] ${message}`);
}

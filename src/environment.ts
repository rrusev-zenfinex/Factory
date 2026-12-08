/**
 * A stage could not run because of a limit of the machine (port taken, tool missing, permission denied, ...), not because
 * of the code under test. The run pauses and asks a human to fix the environment and click Retry; it is NOT counted as a
 * failed attempt in any loop.
 */
export class EnvironmentBlockedError extends Error {}

const ENV_PATTERNS = [
  /EADDRINUSE/i,
  /address already in use/i,
  /only one usage of each socket address/i,
  /is not recognized as an internal or external command/i,
  /is not recognized as the name of a cmdlet/i,
  /command not found/i,
  /\bENOENT\b/,
  /\bEACCES\b/,
  /\bEPERM\b/,
  /permission denied/i,
  /access is denied/i,
  /no space left on device/i,
  /\bENOSPC\b/,
  /could not find a part of the path/i,
  /you must install or update \.net/i,
  /no .net sdks were found/i,
];

/** True when tool output points at the machine rather than the code (used only for failures to start something). */
export function looksEnvironmental(text: string): boolean {
  return ENV_PATTERNS.some((p) => p.test(text));
}

const ENV_ERROR_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'ENOMEM', 'ENOSPC', 'EMFILE']);
export function isEnvironmentalSpawnError(e: unknown): boolean {
  return !!e && typeof e === 'object' && ENV_ERROR_CODES.has(String((e as { code?: unknown }).code));
}

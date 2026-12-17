/**
 * Coarse labels for already-normalized sandbox stderr.
 * Paths in the input are expected to use a fixture root such as /opt/ws-fixture/.
 */

export type SandboxViolationKind =
  | 'denied_path'
  | 'denied_net'
  | 'timeout'
  | 'unavailable'
  | 'unknown';

const TIMEOUT_PATTERNS = [
  /timed out/i,
  /\btimeout\b/i,
  /time limit exceeded/i,
  /killed by timeout/i,
] as const;

const UNAVAILABLE_PATTERNS = [
  /command was not run/i,
  /is not available/i,
  /not implemented/i,
  /sandbox-exec: command not found/i,
  /bwrap: command not found/i,
  /failed to start sandbox/i,
] as const;

const NET_PATTERNS = [
  /deny network/i,
  /network-outbound/i,
  /network-inbound/i,
  /network is unreachable/i,
  /could not resolve host/i,
  /temporary failure in name resolution/i,
  /name or service not known/i,
  /nodename nor servname/i,
  /failed to connect/i,
  /curl: \((?:5|6|7|28|35|52|55|56|60)\)/i,
  /\bconnect(?:ion)?\s+(?:refused|timed out|reset|aborted|failed|not permitted|denied)\b/i,
  /\bconnect\s+to\b[^\n]*\b(?:refused|timed out|reset|aborted|failed|not permitted|denied)\b/i,
  /\bcan(?:not|'t)\s+connect\b/i,
  /\bcould(?:\s+not|n['’]t)\s+connect\b/i,
  /\bunable to connect\b/i,
  /econnrefused/i,
  /enetunreach/i,
  /eai_again/i,
  /eai_noname/i,
] as const;

const PATH_PATTERNS = [
  /operation not permitted/i,
  /permission denied/i,
  /read-only file system/i,
  /no such file or directory/i,
  /deny file-read/i,
  /deny file-write/i,
] as const;

function normalizeViolationText(stderr: string): string {
  return String(stderr ?? '').replace(/\r\n/g, '\n');
}

function matchesAny(text: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(text));
}

function isTimeoutViolation(text: string, exitCode: number | null): boolean {
  return exitCode === 124 || matchesAny(text, TIMEOUT_PATTERNS);
}

function isUnavailableViolation(text: string): boolean {
  return matchesAny(text, UNAVAILABLE_PATTERNS);
}

/** Classify normalized sandbox stderr into a coarse failure kind. */
export function coarseSandboxViolation(stderr: string, exitCode: number | null): SandboxViolationKind {
  const text = normalizeViolationText(stderr);
  if (isTimeoutViolation(text, exitCode)) return 'timeout';
  if (isUnavailableViolation(text)) return 'unavailable';
  if (matchesAny(text, NET_PATTERNS)) return 'denied_net';
  if (matchesAny(text, PATH_PATTERNS)) return 'denied_path';
  return 'unknown';
}

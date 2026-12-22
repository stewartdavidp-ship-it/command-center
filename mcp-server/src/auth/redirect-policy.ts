// Which redirect addresses the OAuth server will ever send a code to, and
// helpers for writing request values into the sign-in page safely.
//
// Why an allowlist and not just "match the client's registered list":
// registration is open (RFC 7591), so anyone can register a client with their
// own redirect address. Matching only the registered list would still let them
// send David a real sign-in link whose code lands on their server. So a
// redirect address must be BOTH registered by the client AND on this list.

// claude.ai's connector callback. Measured 2026-12-22: all 31 live client
// registrations in production use exactly the first address.
export const DEFAULT_ALLOWED_REDIRECT_URIS: readonly string[] = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
];

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Extra exact addresses from OAUTH_EXTRA_REDIRECT_URIS (comma-separated). */
export function extraAllowedRedirectUris(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.OAUTH_EXTRA_REDIRECT_URIS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * True when a code may ever be sent to this address.
 * - an exact entry on the allowlist, or
 * - a loopback address on any port (RFC 8252 §7.3, used by Claude Code and
 *   other local clients): a code sent there stays on the signer's own machine.
 */
export function isAllowedRedirectUri(
  uri: unknown,
  extra: readonly string[] = extraAllowedRedirectUris()
): uri is string {
  if (typeof uri !== "string" || uri.length === 0 || uri.length > 2000) return false;
  if (DEFAULT_ALLOWED_REDIRECT_URIS.includes(uri) || extra.includes(uri)) return true;

  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.hash || u.username || u.password) return false;
  return u.protocol === "http:" && LOOPBACK_HOSTS.has(u.hostname);
}

/** Exact string match against the client's registered list (no prefix, no normalising). */
export function isRegisteredRedirectUri(
  client: { redirect_uris?: unknown },
  uri: unknown
): boolean {
  return (
    typeof uri === "string" &&
    Array.isArray(client.redirect_uris) &&
    client.redirect_uris.includes(uri)
  );
}

/**
 * JSON for use inside an inline <script>. JSON.stringify alone is not enough:
 * "</script>" in a value would end the block, and U+2028/2029 break older parsers.
 */
export function scriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Registration limit: at most `max` new clients per `windowMs`, server-wide.
 * claude.ai registered 31 clients in ~9 months, so 20 an hour never touches it,
 * while a flood can no longer push David's client out of the 100-client store.
 * In-memory, so per instance; Cloud Run's small instance count keeps it tight enough.
 */
export function createRegistrationLimiter(max = 20, windowMs = 60 * 60 * 1000) {
  let stamps: number[] = [];
  return function allow(now: number = Date.now()): boolean {
    stamps = stamps.filter((t) => now - t < windowMs);
    if (stamps.length >= max) return false;
    stamps.push(now);
    return true;
  };
}

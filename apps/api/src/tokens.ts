/**
 * API-key token minting and hashing. Pure and dependency-free so it can be
 * unit-tested outside the Worker runtime (Web Crypto is available in Node 18+).
 *
 * Shape: `flow_` + base64url(32 random bytes). Only the sha256 hex of the whole
 * token is ever stored, and the plaintext is returned exactly once, at create.
 */

export const TOKEN_PREFIX = "flow_";
const TOKEN_BYTES = 32;

/** base64url, no padding — safe in headers, URLs and shell quoting. */
export function base64UrlEncode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export function base64UrlDecode(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

/** Mint a fresh bearer token. Uses the CSPRNG, never Math.random. */
export function generateApiToken(): string {
  return TOKEN_PREFIX + base64UrlEncode(crypto.getRandomValues(new Uint8Array(TOKEN_BYTES)));
}

/** Lowercase hex. */
export function toHex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Lowercase sha256 hex of a string. For an api key, what ApiKey.tokenHash stores. */
export async function sha256Hex(text: string): Promise<string> {
  return toHex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

/** True when the value looks like one of our tokens. Cheap pre-filter only. */
export function looksLikeApiToken(value: string): boolean {
  return value.startsWith(TOKEN_PREFIX) && value.length > TOKEN_PREFIX.length + 20;
}

/**
 * Extract the bearer credential from an Authorization header.
 * Returns null for a missing or non-Bearer header.
 */
export function parseBearer(header: string | null | undefined): string | null {
  return /^Bearer\s+(.+)$/i.exec((header ?? "").trim())?.[1]?.trim() || null;
}

// Prefixed, URL-safe, nanoid-style ids. No dependency: 64-char alphabet so
// `byte & 63` is unbiased.
const ALPHABET =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_";

export const ID_PREFIX = {
  task: "tk_",
  list: "ls_",
  space: "sp_",
  status: "st_",
  subtask: "sb_",
  comment: "cm_",
  attachment: "at_",
  user: "us_",
  automationRule: "ar_",
  apiKey: "ak_",
} as const;

export type IdPrefix = (typeof ID_PREFIX)[keyof typeof ID_PREFIX];

function randomChars(size: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(size));
  return Array.from(bytes, (byte) => ALPHABET[byte & 63]).join("");
}

/** `id("tk_")` -> `tk_Kf3aQ8xZ1mLp`. 12 random chars ≈ 72 bits. */
export function id(prefix: IdPrefix): string {
  return prefix + randomChars(12);
}

/** Prefix on inbound webhook tokens, so a leaked string is identifiable. */
export const INBOUND_TOKEN_PREFIX = "inb_";

/**
 * Opaque token for inbound webhook URLs (Gleap etc.). Not an entity id.
 *
 * Prefixed `inb_` so the credential is recognisable in logs, secret scanners
 * and Gleap's config UI. Lookup is an exact-match on the stored string, so
 * tokens minted before the prefix existed keep working untouched.
 */
export function token(): string {
  return INBOUND_TOKEN_PREFIX + randomChars(32);
}

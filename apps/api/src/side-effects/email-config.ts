import { isPlaceholderEmail } from "@flow/shared/placeholder-email";
import { isEmailDryRun } from "@flow/core/env";

export const DEFAULT_EMAIL_FROM = { email: "flow@mail.example.com", name: "Flow" };

export class EmailConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmailConfigError";
  }
}

/**
 * Structural, so apps/api's Env (EMAIL_DRY_RUN/APP_HOSTNAME plus the DO, R2 and
 * Queue bindings) is assignable without either side importing the other.
 */
export interface SideEffectEnv {
  EMAIL_DRY_RUN?: string;
  APP_HOSTNAME?: string;
  EMAIL_FROM?: string;
  EMAIL_FROM_NAME?: string;
  EMAIL_BRAND_NAME?: string;
  EMAIL_REQUESTER_FROM_NAME?: string;
  /** Reply-To for an emailed comment: `<alias>@EMAIL_INTAKE_DOMAIN`, back onto the ticket. */
  EMAIL_INTAKE_DOMAIN?: string;
  SEND_EMAIL?: SendEmail;
}

/**
 * Refuse an individual live send (`EMAIL_DRY_RUN === "false"`) when `EMAIL_FROM`
 * is unset or uses a placeholder domain. No-op when dry-run is on; Access vars
 * are intentionally ignored and `EMAIL_REQUESTER_FROM_NAME` stays optional.
 */
export function assertLiveEmailSender(env: Pick<SideEffectEnv, "EMAIL_DRY_RUN" | "EMAIL_FROM">): void {
  if (isEmailDryRun(env)) return;
  const sender = env.EMAIL_FROM?.trim() ?? "";
  if (!sender) {
    throw new EmailConfigError("EMAIL_DRY_RUN is off but EMAIL_FROM is not set");
  }
  if (isPlaceholderEmail(sender)) {
    throw new EmailConfigError(
      `EMAIL_DRY_RUN is off but EMAIL_FROM "${sender}" uses a placeholder domain`
    );
  }
}

/** Sender identity from EMAIL_FROM / EMAIL_FROM_NAME vars, with safe fallbacks. */
export function emailFrom(env: SideEffectEnv): { email: string; name: string } {
  return {
    email: env.EMAIL_FROM?.trim() || DEFAULT_EMAIL_FROM.email,
    name: env.EMAIL_FROM_NAME || DEFAULT_EMAIL_FROM.name,
  };
}

/** Wordmark for the branded email header: EMAIL_BRAND_NAME, else EMAIL_FROM_NAME, else "Flow". */
export function emailBrandName(env: SideEffectEnv): string {
  return env.EMAIL_BRAND_NAME || env.EMAIL_FROM_NAME || "Flow";
}

/** emailFrom for requester-facing mail, named EMAIL_REQUESTER_FROM_NAME, else emailBrandName. */
export function requesterFrom(env: SideEffectEnv): { email: string; name: string } {
  return { ...emailFrom(env), name: env.EMAIL_REQUESTER_FROM_NAME || emailBrandName(env) };
}

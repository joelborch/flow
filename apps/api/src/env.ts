/// <reference types="@cloudflare/workers-types" />
import type { Env as CoreEnv } from "@flow/core";
import {
  appHostname,
  isEmailDryRun,
  isEmailIntakeReplyEnabled,
  isSandbox,
} from "@flow/core/env";
import type { Actor, ApiKey, User } from "@flow/shared";

export { appHostname, isEmailDryRun, isEmailIntakeReplyEnabled, isSandbox };

/**
 * Worker environment. CoreEnv supplies the bindings (WORKSPACE, ATTACHMENTS,
 * SIDE_EFFECTS, ASSETS); everything below is a plain var or secret declared in
 * wrangler.jsonc.
 */
export type Env = CoreEnv & {
  /** "true" (default) => send_email actions log instead of sending; any value other than "false" keeps dry-run on. */
  EMAIL_DRY_RUN: string;
  /** Public hostname, used in webhook envelopes and task URLs. */
  APP_HOSTNAME: string;
  /** Cloudflare Access team domain, e.g. "your-team.cloudflareaccess.com". */
  ACCESS_TEAM_DOMAIN: string;
  /** Cloudflare Access application AUD tag (hex). */
  ACCESS_AUD: string;
  /** Opt-in to Access Managed OAuth on /mcp/oauth only; unset is disabled. */
  MCP_ACCESS_OAUTH_ENABLED?: string;
  /** Audience of the separate MCP OAuth Access app; never replaces browser AUD. */
  MCP_ACCESS_AUD?: string;
  /** Email of the workspace owner; the fallback identity for dev + inbound. */
  OWNER_EMAIL: string;
  /** Sender address for automation/notification email (default flow@mail.example.com). */
  EMAIL_FROM?: string;
  /** Sender display name for outbound email (default "Flow"). */
  EMAIL_FROM_NAME?: string;
  /** Wordmark shown in the branded email header (default EMAIL_FROM_NAME ?? "Flow"). */
  EMAIL_BRAND_NAME?: string;
  /** Display name on acknowledgements and replies sent to ticket requesters (default emailBrandName). */
  EMAIL_REQUESTER_FROM_NAME?: string;
  /** JSON object mapping exact Gleap project IDs to their screenshot API tokens. */
  GLEAP_PROJECT_TOKENS_JSON?: string;
  /** Comma-separated HTTPS host allowlist for rendered Gleap screenshot URLs. */
  GLEAP_ATTACHMENT_HOSTS?: string;
  /**
   * Domain Email Routing sends to the `email()` handler, e.g.
   * "tickets.example.com". Informational: GET /api/email-intakes
   * returns it so the UI can show full intake addresses.
   */
  EMAIL_INTAKE_DOMAIN?: string;
  /**
   * "true" turns on intake acknowledgements. Off until a real Cloudflare-routed
   * message has confirmed which authentication-results header Cloudflare
   * writes, because an ack only goes to senders that header vouches for.
   */
  EMAIL_INTAKE_ACK?: string;
  /**
   * "true" lets a person in the web app (or an api key allowed to) email a
   * comment back to the requester of a ticket that came in by email. Read by
   * the DO, which refuses replies while it's off; the panel then hides the
   * option.
   */
  EMAIL_INTAKE_REPLY?: string;
  /** Email Service binding (`send_email` in wrangler.jsonc): notifications, automations, intake acks and replies. */
  SEND_EMAIL?: SendEmail;
  /**
   * Local-dev escape hatch. Auth resolves to the owner user when this is
   * exactly the string "true". Anything else (including unset) fails closed.
   */
  DEV_NO_AUTH?: string;
  /**
   * The public sandbox only (sandbox/wrangler.jsonc). "true" gives every hour
   * its own throwaway workspace (see workspaceName), and SANDBOX_TOKEN is the
   * published key that acts as the sandbox's demo member there.
   */
  SANDBOX?: string;
  SANDBOX_TOKEN?: string;
  /** Per-IP request limit in front of the sandbox (a Workers rate limiting binding). */
  SANDBOX_RATE_LIMIT?: RateLimit;
  /** The sandbox's total request limit, counted per Cloudflare location. */
  SANDBOX_TOTAL_LIMIT?: RateLimit;
};

/** Single workspace by design: one fixed DO instance holds everything. */
export const WORKSPACE_NAME = "main";

/** How long a sandbox workspace lives before visitors move to a fresh one. */
export const SANDBOX_PERIOD_MS = 3_600_000;

/**
 * The DO instance a request talks to: always "main", except on the sandbox,
 * where each hour gets a new, empty one ("sandbox-<hour>"). Starting the hour
 * on a fresh instance is the reset; the cron then wipes the old one.
 */
export function workspaceName(env: { SANDBOX?: string }, now: number = Date.now()): string {
  return isSandbox(env) ? `sandbox-${Math.floor(now / SANDBOX_PERIOD_MS)}` : WORKSPACE_NAME;
}

/** True only when intake acknowledgements are explicitly enabled (`EMAIL_INTAKE_ACK === "true"`). */
export function isEmailIntakeAckEnabled(env: Pick<Env, "EMAIL_INTAKE_ACK">): boolean {
  return env.EMAIL_INTAKE_ACK === "true";
}

/** True only when Access Managed OAuth on `/mcp/oauth` is explicitly enabled. */
export function isMcpAccessOAuthEnabled(env: Pick<Env, "MCP_ACCESS_OAUTH_ENABLED">): boolean {
  return env.MCP_ACCESS_OAUTH_ENABLED === "true";
}

/** Fail closed: local dev auth bypass activates only when `DEV_NO_AUTH === "true"`. */
export function isDevNoAuth(env: Pick<Env, "DEV_NO_AUTH">): boolean {
  return env.DEV_NO_AUTH === "true";
}

/** Header the Worker uses to hand the resolved user id to the DO on /ws. */
export const WS_USER_HEADER = "X-Flow-User-Id";

/** Resolved caller identity, attached to every authenticated request. */
export type AuthContext = {
  user: User;
  actor: Actor;
  /** Present only on the API-key path. */
  apiKey: ApiKey | null;
};

/** Hono generic for the whole app. */
export type AppEnv = {
  Bindings: Env;
  Variables: { auth: AuthContext };
};

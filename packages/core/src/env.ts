/// <reference types="@cloudflare/workers-types" />

/**
 * Bindings and runtime environment variables read inside `@flow/core` helper
 * modules.
 *
 * Kept separate from `Env` (which adds `WORKSPACE: DurableObjectNamespace<Workspace>`
 * in `src/index.ts`) so internal core modules never import `./index.js` and
 * the package stays strictly acyclic.
 */
export interface CoreEnv {
  ATTACHMENTS: R2Bucket;
  SIDE_EFFECTS: Queue;
  ASSETS: Fetcher;
  /**
   * Both come from wrangler `vars` and are read by the automation engine
   * (`{{task.url}}` and the send_email dry-run flag). Optional here so a test
   * harness can omit them; apps/api narrows them to required strings.
   */
  APP_HOSTNAME?: string;
  EMAIL_DRY_RUN?: string;
  /** "true" lets a person email a comment back to a ticket's requester. Off when unset. */
  EMAIL_INTAKE_REPLY?: string;
  /**
   * "true" on the public sandbox Worker (sandbox/wrangler.jsonc). Each sandbox
   * workspace lives for an hour and is then wiped, so it schedules no recurring
   * jobs: an alarm would wake the dead workspace for nothing, and a backup would
   * write to R2 on the visitor's behalf.
   */
  SANDBOX?: string;
}

/** Fail closed: outbound mail stays in dry-run unless explicitly set to `"false"`. */
export function isEmailDryRun(env: Pick<CoreEnv, "EMAIL_DRY_RUN">): boolean {
  return env.EMAIL_DRY_RUN !== "false";
}

/** True only on the public ephemeral sandbox Worker (`SANDBOX === "true"`). */
export function isSandbox(env: Pick<CoreEnv, "SANDBOX">): boolean {
  return env.SANDBOX === "true";
}

/** True only when commenter replies to ticket requesters are explicitly enabled. */
export function isEmailIntakeReplyEnabled(env: Pick<CoreEnv, "EMAIL_INTAKE_REPLY">): boolean {
  return env.EMAIL_INTAKE_REPLY === "true";
}

/** Configured deployment hostname, falling back to a neutral address when unset. */
export function appHostname(env: Pick<CoreEnv, "APP_HOSTNAME">, fallback = "localhost"): string {
  const host = env.APP_HOSTNAME?.trim();
  return host ? host : fallback;
}

import type { SideEffectPayload } from "@flow/core/automation";

export const WEBHOOK_TIMEOUT_MS = 7_000;
export const SIGNATURE_HEADER = "X-Flow-Signature";

/**
 * Thrown by deliverWebhook so the caller knows whether the failure is worth
 * retrying. `retryable` covers network failures (no `status`) and
 * 408/429/5xx; a 404/410/422/etc. is permanent — the endpoint told us
 * plainly that this exact payload will never be accepted, so retrying burns
 * 5 attempts before dead-lettering for no benefit.
 */
export class WebhookDeliveryError extends Error {
  readonly retryable: boolean;
  readonly status?: number;
  constructor(message: string, retryable: boolean, status?: number) {
    super(message);
    this.name = "WebhookDeliveryError";
    this.retryable = retryable;
    if (status !== undefined) this.status = status;
  }
}

/** 408 (timeout) and 429 (rate limit) are worth retrying same as 5xx. */
export function isRetryableWebhookStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/** Lowercase hex HMAC-SHA256 of `body` under `secret`. */
export async function hmacSha256Hex(secret: string, body: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(body));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function deliverWebhook(
  payload: Extract<SideEffectPayload, { kind: "webhook" }>
): Promise<void> {
  const body = JSON.stringify(payload.body);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "user-agent": "flow-automations/1",
    "x-flow-event": payload.body.event ?? "",
    "x-flow-rule": payload.ruleId,
  };
  if (payload.secret) headers[SIGNATURE_HEADER] = await hmacSha256Hex(payload.secret, body);

  let res: Response;
  try {
    res = await fetch(payload.url, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
  } catch (err) {
    // DNS failure, connection refused, timeout abort, etc. — no response at
    // all, so there is nothing to classify against; always retryable.
    throw new WebhookDeliveryError(
      `webhook ${payload.url} request failed: ${err instanceof Error ? err.message : String(err)}`,
      true
    );
  }

  if (!res.ok) {
    const detail = await res.text().then((t) => t.slice(0, 500)).catch(() => "");
    throw new WebhookDeliveryError(
      `webhook ${payload.url} returned ${res.status}: ${detail}`,
      isRetryableWebhookStatus(res.status),
      res.status
    );
  }
  await res.body?.cancel().catch(() => undefined);
}

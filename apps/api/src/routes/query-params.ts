import type { Context } from "hono";
import type { AppEnv } from "../env.js";

/** Every query param that carries a value, so `?before=` is "absent" rather than invalid. */
export function suppliedParams(c: Context<AppEnv>): Record<string, string> {
  return Object.fromEntries([...new URL(c.req.url).searchParams].filter(([, value]) => value !== ""));
}

/** Repeatable params collapse into one array, and `tags=a,b` is accepted as a convenience. */
export function csvParam(q: URLSearchParams, ...names: string[]): string[] | undefined {
  const values = names
    .flatMap((name) => q.getAll(name))
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter((value) => value !== "");
  return values.length > 0 ? values : undefined;
}

export function numberParam(q: URLSearchParams, name: string): number | undefined {
  const raw = q.get(name);
  if (raw === null || raw.trim() === "") return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : Number.NaN; // NaN -> Zod reports it
}

/** Only the keys that were actually supplied, so Zod defaults still apply. */
export function definedOnly(values: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));
}

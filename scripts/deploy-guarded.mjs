#!/usr/bin/env node
// Guarded macOS production deploy with checkout-boundary checks, git-tracked
// target checks (no skip-worktree/assume-unchanged or gitignored source files),
// strict .env/env-override rejection, explicit environment & Cloudflare account
// resolution, resolved config inspection, and native /usr/bin/osascript
// human-presence confirmation.
//
// Limitations (fail-closed scope):
// - Refuses any .env* / .dev.vars* file holding CLOUDFLARE_API_TOKEN (or any
//   CLOUDFLARE_*, WRANGLER_*, or CF_* variable); authenticate via
//   `wrangler login` or shell env outside .env files instead. Multiline quoted
//   .env / .dev.vars values (e.g. pretty-printed JSON) fail closed cleanly as
//   unparseable rather than guessing across lines.
// - Inspects only the checked-out wrangler config `vars` block and cannot see
//   DEV_NO_AUTH if set remotely as a Worker secret or dashboard variable
//   (for example under `keep_vars: true`).
// - Human-presence confirmation via `/usr/bin/osascript` relies on macOS
//   Accessibility boundaries (any local process already granted macOS
//   Accessibility permission could script clicking the dialog button).
//
// Usage (macOS only):
//   pnpm run deploy
//   pnpm run deploy -- --config apps/api/wrangler.jsonc
//   pnpm run deploy -- --config wrangler.jsonc --env production
//   pnpm run deploy:demo
//   pnpm run deploy:sandbox
//   FLOW_WRANGLER_CONFIG=apps/api/wrangler.jsonc pnpm run deploy

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PLACEHOLDER_EMAIL_DOMAINS,
  isPlaceholderEmail,
} from "../packages/shared/src/placeholder-email.mjs";

export const DEFAULT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REQUIRED_LIVE_EMAIL_VARS = [
  "EMAIL_FROM",
  "EMAIL_FROM_NAME",
  "EMAIL_BRAND_NAME",
];
export const OSASCRIPT_PATH = "/usr/bin/osascript";

export { PLACEHOLDER_EMAIL_DOMAINS, isPlaceholderEmail };

const SECRET_VAR_PATTERN = /(SECRET|PASSWORD|PRIVATE_KEY|TOKEN|KEY)/i;
const FORBIDDEN_ENV_FILE_VAR_PATTERN = /^(CLOUDFLARE_|WRANGLER_|CF_)/i;
const ENV_FILE_NAME_PATTERN = /^(\.env(\..+)?|\.dev\.vars(\..+)?)$/i;
const TOP_LEVEL_ONLY_WRANGLER_KEYS = [
  "site",
  "keep_vars",
  "alias",
  "addresses",
  "text_blobs",
  "data_blobs",
  "wasm_modules",
];
const INHERITABLE_WRANGLER_KEYS = [
  "name",
  "main",
  "assets",
  "account_id",
  "compatibility_date",
  "compatibility_flags",
  "workers_dev",
  "preview_urls",
  "base_dir",
  "tsconfig",
  "build",
  "route",
  "routes",
  "triggers",
  "migrations",
  "rules",
  "logfwdr",
  "find_additional_modules",
  "no_bundle",
];

const DISALLOWED_PROCESS_ENV = [
  ["CLOUDFLARE_ENV", "CLOUDFLARE_ENV is set; unset it and pass --env <name> explicitly so the target environment is unambiguous"],
  ["CLOUDFLARE_API_BASE_URL", "CLOUDFLARE_API_BASE_URL is set; unset it so deploy-guarded uses Cloudflare's default API endpoint"],
  ["CF_API_BASE_URL", "CF_API_BASE_URL is set; unset it so deploy-guarded uses Cloudflare's default API endpoint"],
  ["CLOUDFLARE_API_HEADERS", "CLOUDFLARE_API_HEADERS is set; unset it before running deploy-guarded"],
  ["CLOUDFLARE_COMPLIANCE_REGION", "CLOUDFLARE_COMPLIANCE_REGION is set; unset it so deploy-guarded uses Cloudflare's default compliance endpoint"],
];

const DEPLOY_FLAGS = [
  { name: "config", long: "--config", short: "-c", operand: "a path", inlineOperand: "a non-empty path" },
  { name: "env", long: "--env", short: "-e", operand: "an environment name", inlineOperand: "a non-empty environment name" },
];

/**
 * Parse CLI arguments strictly and refuse ambient `CLOUDFLARE_ENV`,
 * `CLOUDFLARE_API_BASE_URL`, `CF_API_BASE_URL`, `CLOUDFLARE_API_HEADERS`, or
 * `CLOUDFLARE_COMPLIANCE_REGION`. Only `--config <path>`, `--config=<path>`,
 * `-c <path>`, `--env <name>`, `--env=<name>`, `-e <name>`, or
 * `FLOW_WRANGLER_CONFIG` are accepted.
 */
export function parseDeployArgs(argv, { cwd = process.cwd(), env = process.env, root = DEFAULT_ROOT } = {}) {
  for (const [key, message] of DISALLOWED_PROCESS_ENV) {
    if (env[key]?.trim()) throw new Error(message);
  }

  const values = { config: null, env: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") continue;
    const flag = DEPLOY_FLAGS.find(({ long, short }) => arg === long || arg === short || arg.startsWith(`${long}=`));
    if (!flag) {
      throw new Error(
        `unexpected argument "${arg}"; deploy-guarded only accepts --config <path> and --env <name>`
      );
    }
    const isInline = arg.startsWith(`${flag.long}=`);
    const raw = isInline ? arg.slice(flag.long.length + 1) : argv[++i];
    const value = flag.name === "env" ? raw?.trim() : raw;
    if (!value) {
      throw new Error(isInline ? `${flag.long}= requires ${flag.inlineOperand}` : `${arg} requires ${flag.operand}`);
    }
    if (values[flag.name] !== null) throw new Error(`duplicate ${flag.name} flag`);
    values[flag.name] = value;
  }

  const config = values.config ?? env.FLOW_WRANGLER_CONFIG?.trim();
  const configPath = config ? resolve(cwd, config) : join(root, "apps", "api", "wrangler.jsonc");
  return { configPath, envName: values.env };
}

/** Backwards-compatible wrapper returning only the resolved config path. */
export function parseConfigArg(argv, opts) {
  return parseDeployArgs(argv, opts).configPath;
}

function envWithout(env, keyPattern) {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !keyPattern.test(key)));
}

/**
 * Return a copy of `env` stripped of `CLOUDFLARE_ENV`, `CLOUDFLARE_API_BASE_URL`,
 * `CLOUDFLARE_API_KEY`, `CLOUDFLARE_EMAIL`, `CLOUDFLARE_API_HEADERS`,
 * `CLOUDFLARE_COMPLIANCE_REGION`, `CLOUDFLARE_INCLUDE_PROCESS_ENV`, every
 * `WRANGLER_*` override, and `CF_API_TOKEN`, `CF_ACCOUNT_ID`, `CF_API_BASE_URL`,
 * `CF_API_KEY`, and `CF_EMAIL`.
 */
export function sanitizedWranglerEnv(env) {
  return envWithout(
    env,
    /^(CLOUDFLARE_ENV|CLOUDFLARE_API_BASE_URL|CLOUDFLARE_API_KEY|CLOUDFLARE_EMAIL|CLOUDFLARE_API_HEADERS|CLOUDFLARE_COMPLIANCE_REGION|CLOUDFLARE_INCLUDE_PROCESS_ENV|WRANGLER_.*|CF_API_TOKEN|CF_ACCOUNT_ID|CF_API_BASE_URL|CF_API_KEY|CF_EMAIL)$/i
  );
}

/** Return a copy of `env` stripped of ambient `VITE_*` variables before building the SPA. */
export function sanitizedWebBuildEnv(env) {
  return envWithout(env, /^VITE_/i);
}

/**
 * Strictly scan `.env*` and `.dev.vars*` files in `dirs` (handling CRLF, lone
 * `\r`, U+2028/U+2029, and `KEY=value` or `KEY: value`), refusing any
 * unparseable non-comment line or any `CLOUDFLARE_*`, `WRANGLER_*`, or `CF_*`
 * key. Never logs or interpolates variable values.
 */
export function assertNoEnvFileOverrides(dirs, checkoutRoot) {
  const realRoot = realpathSync(checkoutRoot);
  const realDirs = new Set(dirs.filter((dir) => existsSync(dir)).map((dir) => realpathSync(dir)));
  for (const realDir of realDirs) {
    for (const name of readdirSync(realDir).sort()) {
      const fullPath = join(realDir, name);
      if (!ENV_FILE_NAME_PATTERN.test(name) || !existsSync(fullPath) || !statSync(fullPath).isFile()) continue;

      const relFile = isWithinDir(realRoot, fullPath) ? relative(realRoot, fullPath) : fullPath;
      const raw = readFileSync(fullPath, "utf8").replace(/^\uFEFF/, "");
      const found = new Set();
      for (const [idx, rawLine] of raw.split(/\r\n|\r|\n|\u2028|\u2029/).entries()) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#")) continue;
        const match = /^(?:export\s+)?([A-Za-z_][\w.-]*)(?:\s*=|:\s+)/.exec(line);
        if (!match) {
          throw new Error(
            `env file ${relFile} line ${idx + 1} cannot be parsed as KEY=value or KEY: value`
          );
        }
        if (FORBIDDEN_ENV_FILE_VAR_PATTERN.test(match[1])) found.add(match[1]);
      }
      if (found.size > 0) {
        throw new Error(
          `env file ${relFile} sets forbidden override variable(s): ${[...found].join(", ")}; remove them before running deploy-guarded`
        );
      }
    }
  }
}

/** Return true iff `targetReal` equals `parentReal` or lies strictly inside it. */
function isWithinDir(parentReal, targetReal) {
  const rel = relative(parentReal, targetReal);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Resolve `absPath` through the deepest existing ancestor's `realpathSync`, so
 * symlinks in parent directories are caught even before build output exists.
 */
function resolveRealThroughAncestors(absPath) {
  if (existsSync(absPath)) return realpathSync(absPath);
  return join(resolveRealThroughAncestors(dirname(absPath)), basename(absPath));
}

function assertNoProtoKeys(value, path = "$") {
  if (Array.isArray(value)) {
    value.forEach((item, i) => assertNoProtoKeys(item, `${path}[${i}]`));
    return;
  }
  if (!isPlainObject(value)) return;
  for (const key of Object.keys(value)) {
    if (key === "__proto__") {
      throw new Error(`wrangler config must not contain "__proto__" key at ${path}`);
    }
    assertNoProtoKeys(value[key], `${path}.${key}`);
  }
}

/**
 * String-aware JSONC parser: strips comments (`//`, `/* ... *\/`) and trailing
 * commas strictly outside double-quoted string literals so string contents like
 * `", }"` or `"//"` are never altered. Ends `//` comments at both `\r` and `\n`
 * to match Wrangler's `jsonc-parser` line-break rules.
 */
export function parseJsonc(src) {
  // Each pattern matches whole string literals first, so the comment and comma
  // alternatives can only ever match outside them. A bare "/*" token is a block
  // comment that never closes.
  const noComments = src.replace(/"(?:[^"\\]|\\[\s\S])*"?|\/\/[^\r\n]*|\/\*(?:[\s\S]*?\*\/)?/g, (token) => {
    if (token === "/*") throw new Error("unterminated block comment in wrangler config");
    return token.startsWith('"') ? token : "";
  });
  const cleaned = noComments.replace(/"(?:[^"\\]|\\[\s\S])*"?|,(?=\s*[}\]])/g, (token) => (token === "," ? "" : token));
  const parsed = JSON.parse(cleaned);
  assertNoProtoKeys(parsed);
  return parsed;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Verify a path field resolves strictly inside `realRoot` relative to `baseDir` (including symlinks). */
function resolveContainedPath(rawValue, fieldName, baseDir, realRoot, mustExist) {
  if (typeof rawValue !== "string" || !rawValue.trim()) {
    throw new Error(`${fieldName} must be a non-empty string`);
  }
  if (isAbsolute(rawValue)) {
    throw new Error(`${fieldName} must be a relative path: ${rawValue}`);
  }
  const rawResolved = resolve(baseDir, rawValue);
  if (!isWithinDir(realRoot, rawResolved)) {
    throw new Error(`${fieldName} escapes checkout (${rawValue} -> ${rawResolved})`);
  }
  const ancestorReal = resolveRealThroughAncestors(rawResolved);
  if (!isWithinDir(realRoot, ancestorReal)) {
    throw new Error(`${fieldName} symlink escapes checkout (${rawValue} -> ${ancestorReal})`);
  }
  if (existsSync(rawResolved)) {
    const real = realpathSync(rawResolved);
    if (!isWithinDir(realRoot, real)) {
      throw new Error(`${fieldName} resolves outside checkout (${rawValue} -> ${real})`);
    }
    return real;
  }
  if (mustExist) {
    throw new Error(`${fieldName} does not exist: ${ancestorReal}`);
  }
  return ancestorReal;
}

function assertNoTopLevelOnlyKeys(envBlock, envName) {
  for (const key of TOP_LEVEL_ONLY_WRANGLER_KEYS) {
    if (envBlock[key] !== undefined) {
      throw new Error(`env.${envName}.${key} is not allowed (top-level only in Wrangler)`);
    }
  }
}

/**
 * Compute the effective Wrangler target configuration for `envName` (or top-level
 * when `envName` is null). Follows Wrangler inheritance: inheritable settings
 * (`route`, `routes`, `workers_dev`, `preview_urls`, `triggers`, `migrations`,
 * etc.) inherit independently into `env.<name>` unless overridden on the env
 * block; top-level-only keys (`site`, `keep_vars`, `alias`, `*_blobs`,
 * `wasm_modules`) are taken strictly from top-level `config` and refused under
 * `env.<name>`; `vars`, `define`, and bindings are NOT inherited.
 */
export function resolveEffectiveConfig(config, envName) {
  if (!envName) return config;
  if (!isPlainObject(config.env) || !Object.hasOwn(config.env, envName) || !isPlainObject(config.env[envName])) {
    throw new Error(`wrangler environment "${envName}" is not defined in config.env`);
  }
  const envBlock = config.env[envName];
  assertNoTopLevelOnlyKeys(envBlock, envName);
  const merged = {};
  for (const key of [...TOP_LEVEL_ONLY_WRANGLER_KEYS, ...INHERITABLE_WRANGLER_KEYS]) {
    if (Object.hasOwn(config, key) && config[key] !== undefined) merged[key] = config[key];
  }
  if (typeof config.name === "string" && config.name.trim()) merged.name = `${config.name}-${envName}`;
  return Object.assign(merged, envBlock);
}

function assertOptionalObject(value, label) {
  if (value !== undefined && !isPlainObject(value)) throw new Error(`${label} must be an object`);
}

function assertOptionalArray(value, label) {
  if (value !== undefined && !Array.isArray(value)) throw new Error(`${label} must be an array`);
}

function assertEmptyObject(value, label) {
  assertOptionalObject(value, label);
  const keys = Object.keys(value ?? {});
  if (keys.length > 0) throw new Error(`${label} is not allowed in guarded deploys (${keys.join(", ")})`);
}

function assertEmptyArray(value, label) {
  assertOptionalArray(value, label);
  if (value?.length > 0) throw new Error(`${label} is not allowed in guarded deploys`);
}

function assertDisabledBoolean(value, label) {
  if (value !== undefined && typeof value !== "boolean") throw new Error(`${label} must be a boolean`);
  if (value) throw new Error(`${label} is not allowed in guarded deploys`);
}

function validateDurableObjects(durableObjects, label) {
  assertOptionalObject(durableObjects, label);
  if (durableObjects?.script_name != null) {
    throw new Error(`${label}.script_name is not allowed in guarded deploys`);
  }
  assertOptionalArray(durableObjects?.bindings, `${label}.bindings`);
  for (const [i, binding] of (durableObjects?.bindings ?? []).entries()) {
    assertOptionalObject(binding, `${label}.bindings[${i}]`);
    if (String(binding.script_name ?? "").trim() !== "") {
      throw new Error(`${label}.bindings[${i}].script_name is not allowed in guarded deploys`);
    }
  }
}

function validateMigrations(migrations, label) {
  assertOptionalArray(migrations, label);
  for (const [i, migration] of (migrations ?? []).entries()) {
    assertOptionalObject(migration, `${label}[${i}]`);
    assertEmptyArray(migration.deleted_classes, `${label}[${i}].deleted_classes`);
  }
}

function assertNoSymlinkPath(rawValue, resolvedPath, baseDir, fieldName) {
  const rawResolved = resolve(baseDir, rawValue);
  if (resolvedPath !== rawResolved || (existsSync(rawResolved) && lstatSync(rawResolved).isSymbolicLink())) {
    throw new Error(`${fieldName} cannot traverse or reference a symlink: ${rawValue}`);
  }
}

function validateBlobBindings(target, labelPrefix, configDir, realRoot, mustExist) {
  const resolvedBlobs = [];
  for (const blobField of ["text_blobs", "data_blobs", "wasm_modules"]) {
    assertOptionalObject(target[blobField], `${labelPrefix}${blobField}`);
    for (const [blobKey, blobPath] of Object.entries(target[blobField] ?? {})) {
      const field = `${blobField}.${blobKey}`;
      if (typeof blobPath === "string" && !isAbsolute(blobPath) && ENV_FILE_NAME_PATTERN.test(basename(blobPath))) {
        throw new Error(`${labelPrefix}${field} cannot reference an env/dev.vars file: ${blobPath}`);
      }
      const primary = resolveContainedPath(blobPath, `${labelPrefix}${field}`, configDir, realRoot, mustExist);
      const rawResolved = resolve(configDir, blobPath);
      if (ENV_FILE_NAME_PATTERN.test(basename(rawResolved)) || ENV_FILE_NAME_PATTERN.test(basename(primary))) {
        throw new Error(`${labelPrefix}${field} cannot reference an env/dev.vars file: ${blobPath}`);
      }
      assertNoSymlinkPath(blobPath, primary, configDir, `${labelPrefix}${field}`);
      if (mustExist && statSync(primary).isDirectory()) {
        throw new Error(`${labelPrefix}${field} must be a file, not a directory: ${blobPath}`);
      }
      resolvedBlobs.push({ field, path: primary });
    }
  }
  return resolvedBlobs;
}

function resolveStrictFile(rawValue, fieldName, configDir, realRoot) {
  if (rawValue === undefined) return null;
  const resolved = resolveContainedPath(rawValue, fieldName, configDir, realRoot, true);
  assertNoSymlinkPath(rawValue, resolved, configDir, fieldName);
  if (statSync(resolved).isDirectory()) {
    throw new Error(`${fieldName} must be a file, not a directory: ${rawValue}`);
  }
  return resolved;
}

function assertDisallowedTargetFeatures(target, labelPrefix) {
  assertEmptyObject(target.alias, `${labelPrefix}alias`);
  assertEmptyObject(target.define, `${labelPrefix}define`);
  assertEmptyObject(target.exports, `${labelPrefix}exports`);
  assertEmptyArray(target.rules, `${labelPrefix}rules`);
  assertDisabledBoolean(target.find_additional_modules, `${labelPrefix}find_additional_modules`);
  assertDisabledBoolean(target.no_bundle, `${labelPrefix}no_bundle`);
  assertOptionalObject(target.triggers, `${labelPrefix}triggers`);
  if (target.triggers?.events !== undefined) {
    throw new Error(`${labelPrefix}triggers.events is not allowed in guarded deploys`);
  }
  if (target.addresses !== undefined) {
    throw new Error(`${labelPrefix}addresses is not allowed in guarded deploys`);
  }
  assertOptionalObject(target.images, `${labelPrefix}images`);
  if (target.images?.url_transformations != null) {
    throw new Error(`${labelPrefix}images.url_transformations is not allowed in guarded deploys`);
  }
  for (const arrayField of ["tail_consumers", "streaming_tail_consumers", "services", "containers"]) {
    assertEmptyArray(target[arrayField], `${labelPrefix}${arrayField}`);
  }
  assertEmptyObject(target.unsafe, `${labelPrefix}unsafe`);
}

function validateTargetBlock(
  target,
  labelPrefix,
  configDir,
  realRoot,
  { inheritedBaseDir = configDir, requireAssetsExist = false, checkDefaultSiteEntry = false }
) {
  // Wrangler always resolves main, assets.directory, tsconfig, and site paths
  // relative to configDir (ignoring base_dir, which only controls moduleRoot).
  const resolveOptional = (value, field, mustExist, baseDir = configDir) =>
    value === undefined ? null : resolveContainedPath(value, `${labelPrefix}${field}`, baseDir, realRoot, mustExist);

  const resolvedBaseDir = resolveOptional(target.base_dir, "base_dir", true) ?? inheritedBaseDir;
  const assertContainedFromBothBases = (value, field) => {
    for (const baseDir of [resolvedBaseDir, configDir]) resolveOptional(value, field, false, baseDir);
  };

  assertDisallowedTargetFeatures(target, labelPrefix);

  const { build, assets, site } = target;
  assertOptionalObject(build, `${labelPrefix}build`);
  if (build?.command != null) {
    throw new Error(`${labelPrefix}build.command is not allowed in guarded deploys`);
  }
  assertContainedFromBothBases(build?.cwd, "build.cwd");
  for (const dir of [build?.watch_dir].flat()) assertContainedFromBothBases(dir, "build.watch_dir");

  const resolvedMain = resolveStrictFile(target.main, `${labelPrefix}main`, configDir, realRoot);
  assertOptionalObject(assets, `${labelPrefix}assets`);
  const resolvedAssetsDir = resolveOptional(assets?.directory, "assets.directory", requireAssetsExist);
  assertOptionalObject(site, `${labelPrefix}site`);
  const resolvedSiteBucket = resolveOptional(site?.bucket, "site.bucket", checkDefaultSiteEntry);
  if (resolvedSiteBucket) {
    assertNoSymlinkPath(site.bucket, resolvedSiteBucket, configDir, `${labelPrefix}site.bucket`);
  }
  let siteEntryRaw = site?.["entry-point"];
  let resolvedSiteEntryPoint = resolveOptional(siteEntryRaw, 'site["entry-point"]', true);
  if (site && !resolvedSiteEntryPoint && !resolvedMain && checkDefaultSiteEntry) {
    siteEntryRaw = "workers-site";
    resolvedSiteEntryPoint = resolveOptional(siteEntryRaw, 'site["entry-point"] (default workers-site)', true);
  }
  if (resolvedSiteEntryPoint) {
    assertNoSymlinkPath(siteEntryRaw, resolvedSiteEntryPoint, configDir, `${labelPrefix}site["entry-point"]`);
  }
  const resolvedTsconfig = resolveStrictFile(target.tsconfig, `${labelPrefix}tsconfig`, configDir, realRoot);
  const resolvedBlobs = validateBlobBindings(target, labelPrefix, configDir, realRoot, checkDefaultSiteEntry);

  validateDurableObjects(target.durable_objects, `${labelPrefix}durable_objects`);
  validateMigrations(target.migrations, `${labelPrefix}migrations`);

  return {
    resolvedBaseDir,
    resolvedMain,
    resolvedAssetsDir,
    resolvedSiteBucket,
    resolvedSiteEntryPoint,
    resolvedTsconfig,
    resolvedBlobs,
  };
}

const REPO_SCAN_MAX_BUFFER = 16 * 1024 * 1024;

/**
 * Fail closed if any tracked file has `skip-worktree` (`S`) or `assume-unchanged`
 * (lowercase tag in `git ls-files -v`), which hides local edits from `git status`
 * and `git diff`.
 */
export function assertNoHiddenGitFlags(checkoutRoot) {
  const flagged = execFileSync("git", ["-c", "core.quotePath=false", "ls-files", "-v"], {
    cwd: checkoutRoot,
    encoding: "utf8",
    maxBuffer: REPO_SCAN_MAX_BUFFER,
  })
    .split(/\r?\n/)
    .filter((line) => /^[Sa-z] /.test(line))
    .map((line) => `${line.slice(2)} (${line[0] === "S" ? "skip-worktree" : "assume-unchanged"})`);
  if (flagged.length > 0) {
    throw new Error(
      `tracked files have skip-worktree or assume-unchanged set: ${flagged.join(", ")}`
    );
  }
}

/**
 * `git status` lines for `paths`, gitignored files included. Always passes
 * `-unormal` so local `status.showUntrackedFiles=no` cannot blind the scan.
 */
function gitStatusLines(cwd, paths, opts) {
  return execFileSync(
    "git",
    ["--literal-pathspecs", "-c", "core.quotePath=false", "status", "--porcelain", "--ignored", "-unormal", "--", ...paths],
    { cwd, encoding: "utf8", ...opts }
  )
    .split(/\r?\n/)
    .filter(Boolean);
}

/**
 * Fail closed if any gitignored or `.git/info/exclude` file exists under
 * `apps/api/src`, `apps/web/src`, or `packages` (ignoring only top-level
 * workspace `packages/<pkg>/node_modules/` directories).
 */
export function assertNoIgnoredSourceFiles(checkoutRoot) {
  const targets = ["apps/api/src", "apps/web/src", "packages"].filter((p) => existsSync(join(checkoutRoot, p)));
  if (targets.length === 0) return;

  const ignored = gitStatusLines(checkoutRoot, targets, { maxBuffer: REPO_SCAN_MAX_BUFFER })
    .filter((line) => line.startsWith("!! ") && !/^!! packages\/[^/]+\/node_modules\/$/.test(line))
    .map((line) => line.slice(3));
  if (ignored.length > 0) {
    throw new Error(`gitignored or excluded files exist in source trees: ${ignored.join(", ")}`);
  }
}

/**
 * Verify that `main`, `tsconfig`, `site.bucket`, `site["entry-point"]`, and
 * `assets.directory` (or `apps/web` for built SPA outputs) are tracked by git in
 * `realRoot`, no tracked file hides edits via index flags, and no
 * gitignored/excluded files exist under `apps/api/src`, `apps/web/src`, or
 * `packages`.
 */
function assertTrackedDeployPaths(
  {
    resolvedMain,
    resolvedAssetsDir,
    resolvedSiteBucket,
    resolvedSiteEntryPoint,
    resolvedTsconfig,
    resolvedBaseDir,
    resolvedBlobs = [],
  },
  configDir,
  realRoot
) {
  assertNoHiddenGitFlags(realRoot);
  assertNoIgnoredSourceFiles(realRoot);

  const isTracked = (relPath) =>
    spawnSync("git", ["--literal-pathspecs", "ls-files", "--error-unmatch", "--", relPath], { cwd: realRoot }).status === 0;
  const assertTracked = (relPath, label) => {
    if (!isTracked(relPath)) throw new Error(`${label} is not tracked by git: ${relPath}`);
  };
  const assertTrackedDir = (absDir, label) => {
    const relDir = relative(realRoot, absDir) || ".";
    assertTracked(relDir, label);
    if (gitStatusLines(realRoot, [relDir]).length > 0) {
      throw new Error(`${label} contains untracked or gitignored files: ${relDir}`);
    }
  };

  if (resolvedMain) {
    assertTracked(relative(realRoot, resolvedMain), "main");
  }
  if (resolvedSiteBucket) {
    assertTrackedDir(resolvedSiteBucket, "site.bucket");
  }
  if (resolvedSiteEntryPoint) {
    if (statSync(resolvedSiteEntryPoint).isDirectory()) {
      assertTrackedDir(resolvedSiteEntryPoint, 'site["entry-point"]');
    } else {
      assertTracked(relative(realRoot, resolvedSiteEntryPoint), 'site["entry-point"]');
    }
  }

  const tsconfigs = new Set(resolvedTsconfig ? [resolvedTsconfig] : []);
  for (const dir of [configDir, resolvedBaseDir]) {
    const implicitTsconfig = join(dir, "tsconfig.json");
    if (!existsSync(implicitTsconfig)) continue;
    const realTsconfig = realpathSync(implicitTsconfig);
    if (!isWithinDir(realRoot, realTsconfig)) {
      throw new Error(`tsconfig.json resolves outside checkout: ${realTsconfig}`);
    }
    assertNoSymlinkPath("tsconfig.json", realTsconfig, dir, "tsconfig.json");
    if (statSync(realTsconfig).isDirectory()) {
      throw new Error(`tsconfig.json must be a file, not a directory: ${implicitTsconfig}`);
    }
    tsconfigs.add(realTsconfig);
  }
  for (const tsconfig of tsconfigs) {
    assertTracked(relative(realRoot, tsconfig), "tsconfig");
  }
  for (const { field, path: blobAbs } of resolvedBlobs) {
    assertTracked(relative(realRoot, blobAbs), field);
  }

  if (selectWebBuildScript(resolvedAssetsDir, realRoot)) {
    if (!isTracked("apps/web/package.json")) {
      throw new Error("apps/web/package.json is not tracked by git");
    }
    const webDirty = gitStatusLines(realRoot, ["apps/web"]).filter(
      (line) => !/^!! apps\/web\/(node_modules|dist|dist-demo)\/$/.test(line)
    );
    if (webDirty.length > 0) {
      throw new Error(`apps/web has uncommitted, untracked, or gitignored changes: ${webDirty.join(", ")}`);
    }
  } else if (resolvedAssetsDir) {
    assertTrackedDir(resolvedAssetsDir, "assets.directory");
  }
}

/**
 * Verify `configPath`, its effective target, and all `env.<name>` blocks keep
 * every path (`main`, `assets.directory`, `base_dir`, `site.bucket`,
 * `site["entry-point"]`, `tsconfig`, `text_blobs`, `build`, `alias`) inside
 * `checkoutRoot`, forbid top-level-only fields inside `env.<name>`, and verify
 * git-tracked `main`, `site`, `tsconfig`, and `assets` targets.
 */
export function validateDeployConfig(configPath, checkoutRoot, { envName = null, requireAssetsExist = false } = {}) {
  const realRoot = realpathSync(checkoutRoot);

  if (!existsSync(configPath)) {
    throw new Error(`wrangler config not found: ${configPath}`);
  }
  const realConfigPath = realpathSync(configPath);
  if (!isWithinDir(realRoot, realConfigPath)) {
    throw new Error(`wrangler config must be inside this checkout (${realRoot}): ${realConfigPath}`);
  }

  const rawBytes = readFileSync(realConfigPath);
  const configSha256 = createHash("sha256").update(rawBytes).digest("hex");
  const config = parseJsonc(rawBytes.toString("utf8"));
  if (!isPlainObject(config)) {
    throw new Error(`wrangler config must parse to an object: ${realConfigPath}`);
  }

  const configDir = dirname(realConfigPath);
  assertNoEnvFileOverrides([configDir, join(realRoot, "apps", "api"), realRoot], realRoot);

  const topPaths = validateTargetBlock(config, "", configDir, realRoot, {
    requireAssetsExist: !envName && requireAssetsExist,
    checkDefaultSiteEntry: !envName,
  });

  assertOptionalObject(config.env, "env");
  for (const [blockName, envBlock] of Object.entries(config.env ?? {})) {
    assertOptionalObject(envBlock, `env.${blockName}`);
    assertNoTopLevelOnlyKeys(envBlock, blockName);
    validateTargetBlock(envBlock, `env.${blockName}.`, configDir, realRoot, {
      inheritedBaseDir: topPaths.resolvedBaseDir,
      requireAssetsExist: blockName === envName && requireAssetsExist,
    });
  }

  const effectiveConfig = resolveEffectiveConfig(config, envName);
  const effectivePaths = validateTargetBlock(effectiveConfig, envName ? `env.${envName}.` : "", configDir, realRoot, {
    requireAssetsExist,
    checkDefaultSiteEntry: true,
  });
  assertTrackedDeployPaths(effectivePaths, configDir, realRoot);

  return {
    configPath: realConfigPath,
    config,
    effectiveConfig,
    environment: envName ?? "(top-level)",
    configSha256,
    ...effectivePaths,
  };
}

function configVars(effectiveConfig) {
  return isPlainObject(effectiveConfig.vars) ? effectiveConfig.vars : {};
}

/**
 * Fail closed if `DEV_NO_AUTH` is enabled on a Worker or Workers Sites target
 * in a guarded production deploy.
 */
export function assertDeployConfigAuthVars(effectiveConfig) {
  if (!effectiveConfig.main && !effectiveConfig.site) return;
  if (String(configVars(effectiveConfig).DEV_NO_AUTH ?? "").trim().toLowerCase() === "true") {
    throw new Error('DEV_NO_AUTH cannot be "true" for a guarded production deploy');
  }
}

/** Map each distinct pattern in singular `route` and array `routes` to its first entry. */
function effectiveRouteEntries({ route, routes }) {
  const entries = new Map();
  for (const entry of [route, ...(Array.isArray(routes) ? routes : [])]) {
    const pattern = isPlainObject(entry) ? entry.pattern : entry;
    if (pattern && typeof pattern === "string" && !entries.has(pattern)) entries.set(pattern, entry);
  }
  return entries;
}

/** Extract all effective route patterns from both singular `route` and array `routes`. */
export function extractEffectiveRoutes(effectiveConfig) {
  return [...effectiveRouteEntries(effectiveConfig).keys()];
}

/** Format effective route entries for display, marking `custom_domain: true` routes. */
export function formatEffectiveRoutes(effectiveConfig) {
  return Array.from(effectiveRouteEntries(effectiveConfig), ([pattern, entry]) =>
    entry.custom_domain ? `${pattern} (custom_domain)` : pattern
  );
}

/**
 * Resolve effective `workers_dev` setting: matches Wrangler's default of
 * publishing on `*.workers.dev` when unset and no `route`/`routes` exist.
 */
export function resolveEffectiveWorkersDev(effectiveConfig) {
  if (typeof effectiveConfig.workers_dev === "boolean") {
    return { value: effectiveConfig.workers_dev, defaulted: false };
  }
  return { value: extractEffectiveRoutes(effectiveConfig).length === 0, defaulted: true };
}

/**
 * Resolve effective `preview_urls` setting: matches live `subdomainDeploy`
 * (`previews_enabled: undefined` when unset, preserving remote state).
 */
export function resolveEffectivePreviewUrls(effectiveConfig) {
  if (typeof effectiveConfig.preview_urls === "boolean") {
    return { value: effectiveConfig.preview_urls, defaulted: false };
  }
  return { value: null, defaulted: true };
}

/** Extract effective cron expressions from `triggers.crons`. */
export function extractEffectiveCrons(effectiveConfig) {
  return Array.isArray(effectiveConfig.triggers?.crons) ? effectiveConfig.triggers.crons : [];
}

function formatBoolSetting(resolved) {
  if (resolved.value === null) return "unchanged (unset)";
  return resolved.defaulted ? `${resolved.value} (default)` : String(resolved.value);
}

const MIGRATION_CLASS_CHANGES = [
  ["new_sqlite_classes", "new_sqlite", (name) => name],
  ["new_classes", "new", (name) => name],
  ["renamed_classes", "rename", (r) => `${r.from}->${r.to}`],
  ["transferred_classes", "transfer", (t) => `${t.from}:${t.from_script}->${t.to}`],
];

/** Summarize DO migrations (tag plus added/renamed/transferred classes) for inspection. */
export function summarizeMigrations({ migrations }) {
  if (!Array.isArray(migrations) || migrations.length === 0) {
    return "(none)";
  }
  return migrations
    .map((m) => {
      const parts = MIGRATION_CLASS_CHANGES.filter(([field]) => Array.isArray(m[field]) && m[field].length).map(
        ([field, label, describe]) => `${label}:${m[field].map(describe).join("+")}`
      );
      const tag = m.tag ?? "(untagged)";
      return parts.length > 0 ? `${tag}(${parts.join(",")})` : tag;
    })
    .join(", ");
}

/**
 * Fail closed at deploy time ONLY when live email sending is enabled
 * (`EMAIL_DRY_RUN === "false"`). Applied even when `keep_vars` is true, and
 * skipped only for assets-only or sandbox configs. `EMAIL_REQUESTER_FROM_NAME`
 * remains optional; Access vars do NOT mark email as live.
 */
export function assertDeployConfigEmailVars(effectiveConfig) {
  if (!effectiveConfig.main && !effectiveConfig.site) return;
  const vars = configVars(effectiveConfig);
  if (vars.SANDBOX === "true" || vars.EMAIL_DRY_RUN !== "false") return;

  const missing = REQUIRED_LIVE_EMAIL_VARS.filter((key) => typeof vars[key] !== "string" || !vars[key].trim());
  if (!missing.includes("EMAIL_FROM") && isPlaceholderEmail(vars.EMAIL_FROM)) {
    missing.push(`EMAIL_FROM (placeholder "${vars.EMAIL_FROM.trim()}")`);
  }
  if (missing.length > 0) {
    throw new Error(
      `live email config (EMAIL_DRY_RUN = "false") requires explicit sender branding (${missing.join(", ")})`
    );
  }
}

/** Pick the Vite build script matching `resolvedAssetsDir`, or null for worker-only/static configs. */
export function selectWebBuildScript(resolvedAssetsDir, checkoutRoot) {
  if (!resolvedAssetsDir) return null;
  const realRoot = realpathSync(checkoutRoot);
  if (resolvedAssetsDir === join(realRoot, "apps", "web", "dist-demo")) return "build:demo";
  if (resolvedAssetsDir === join(realRoot, "apps", "web", "dist")) return "build";
  return null;
}

/** Parse `wrangler whoami --json` stdout and resolve the single target Cloudflare account. */
export function resolveCloudflareAccount({ config, env, whoami }) {
  const cfgId = typeof config.account_id === "string" ? config.account_id.trim() : "";
  const envId = env.CLOUDFLARE_ACCOUNT_ID?.trim();
  if (cfgId && envId && cfgId !== envId) {
    throw new Error(
      "account_id in config conflicts with CLOUDFLARE_ACCOUNT_ID; unset CLOUDFLARE_ACCOUNT_ID or align them"
    );
  }
  const lookupId = cfgId || envId;
  const accounts = Array.isArray(whoami?.accounts) ? whoami.accounts : [];
  const describe = ({ id, name }) => ({ label: `${name} (${id})` });

  if (lookupId) {
    const matched = accounts.find((a) => a?.id === lookupId);
    if (matched) return describe(matched);
    if (cfgId) return { label: `${cfgId} (configured)` };
    throw new Error(
      "CLOUDFLARE_ACCOUNT_ID does not match any account from wrangler whoami; run `wrangler login` or set account_id in config"
    );
  }

  if (whoami?.loggedIn !== true) {
    throw new Error("could not determine Cloudflare account (run `wrangler login` or set account_id)");
  }
  if (accounts.length === 1) return describe(accounts[0]);
  if (accounts.length > 1) {
    throw new Error(
      `multiple Cloudflare accounts (${accounts.map((a) => `${a.name} <${a.id}>`).join(", ")}); set account_id or CLOUDFLARE_ACCOUNT_ID explicitly`
    );
  }
  throw new Error("wrangler whoami returned zero Cloudflare accounts");
}

function queryWranglerWhoami(apiDir, wranglerEnv, spawnFn) {
  const res = spawnFn("pnpm", ["exec", "wrangler", "whoami", "--json"], {
    cwd: apiDir,
    env: wranglerEnv,
    encoding: "utf8",
  });
  if (res.status !== 0) return null;
  const raw = res.stdout ?? "";
  const brace = raw.indexOf("{");
  if (brace === -1) return null;
  try {
    return JSON.parse(raw.slice(brace));
  } catch {
    return null;
  }
}

function summarizeBlobBindings(config) {
  const names = ["text_blobs", "data_blobs", "wasm_modules"].flatMap((field) =>
    Object.keys(config[field] ?? {}).map((key) => `${field}:${key}`)
  );
  return names.length ? `Blobs[${names.join(", ")}]` : null;
}

function summarizeBindings(config) {
  const list = (label, items, describe) =>
    Array.isArray(items) && items.length ? `${label}[${items.map((item) => describe(item ?? {})).join(", ")}]` : null;
  const single = (label, item) => (item?.binding ? `${label}[${item.binding}]` : null);
  const byName = ({ name }) => name;
  const byBinding = ({ binding }) => binding;
  const parts = [
    list("DO", config.durable_objects?.bindings, (b) => `${b.name}:${b.class_name}`),
    list("R2", config.r2_buckets, (b) => `${b.binding}:${b.bucket_name}`),
    list("KV", config.kv_namespaces, byBinding),
    list("D1", config.d1_databases, (d) => `${d.binding}:${d.database_name ?? d.database_id ?? "?"}`),
    list("Queues", config.queues?.producers, (q) => `${q.binding}:${q.queue}`),
    list("QueueConsumers", config.queues?.consumers, (q) => q.queue),
    list("SecretsStore", config.secrets_store_secrets, (s) => `${s.binding}:${s.secret_name ?? "?"}`),
    list("Pipelines", config.pipelines, (p) => `${p.binding}:${p.stream ?? p.pipeline ?? "?"}`),
    list("K2", config.k2, (k) => `${k.binding}:${k.stream ?? "?"}`),
    list("Email", config.send_email, byName),
    list("RateLimits", config.ratelimits, byName),
    list("Hyperdrive", config.hyperdrive, byBinding),
    list("Vectorize", config.vectorize, (v) => `${v.binding}:${v.index_name ?? "?"}`),
    single("AI", config.ai),
    list("AISearch", config.ai_search, (a) => `${a.binding}:${a.instance_name ?? "?"}`),
    list("AISearchNS", config.ai_search_namespaces, (a) => `${a.binding}:${a.namespace ?? "?"}`),
    list("AgentMemory", config.agent_memory, (a) => `${a.binding}:${a.namespace ?? "?"}`),
    list("Analytics", config.analytics_engine_datasets, byBinding),
    single("AnalyticsSQL", config.analytics),
    single("Browser", config.browser),
    list("mTLS", config.mtls_certificates, byBinding),
    list("Dispatch", config.dispatch_namespaces, (d) => `${d.binding}:${d.namespace}`),
    list("Workflows", config.workflows, (w) => `${w.binding}:${w.name}`),
    single("Images", config.images),
    single("Media", config.media),
    single("Stream", config.stream),
    single("Assets", config.assets),
    list("Artifacts", config.artifacts, (a) => `${a.binding}:${a.namespace ?? "?"}`),
    list("Flagship", config.flagship, (f) => `${f.binding}:${f.app_id ?? "?"}`),
    list("RealtimeKit", config.realtimekit, (r) => `${r.binding}:${r.app_id ?? "?"}`),
    list("WorkerLoaders", config.worker_loaders, byBinding),
    list("HelloWorld", config.unsafe_hello_world, byBinding),
    list("Logfwdr", config.logfwdr?.bindings, byName),
    list("VPC", config.vpc_services, (v) => `${v.binding}:${v.service_id ?? "?"}`),
    list("VPCNetworks", config.vpc_networks, (v) => `${v.binding}:${v.network_id ?? v.tunnel_id ?? "?"}`),
    list("OIDC", config.oidc_tokens, (o) => `${o.binding}:${o.audience ?? "?"}`),
    single("VersionMeta", config.version_metadata),
    summarizeBlobBindings(config),
  ];
  return parts.filter(Boolean).join(", ") || "(none)";
}

/** Collapse line breaks, control characters, and bidi overrides so a single value cannot forge extra lines. */
function sanitizeInline(value) {
  return String(value).replace(/[\r\n\u2028\u2029\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+/g, " ").trim();
}

/** Deterministically hash all files in `dirPath` (refusing symlinks). */
export function hashDirectory(dirPath) {
  if (lstatSync(dirPath).isSymbolicLink()) {
    throw new Error(`symlink not allowed in assets directory: ${dirPath}`);
  }
  const hasher = createHash("sha256");
  const walk = (cur, prefix) => {
    for (const name of readdirSync(cur).sort()) {
      const full = join(cur, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) {
        throw new Error(`symlink not allowed in assets directory: ${rel}`);
      }
      if (stat.isDirectory()) {
        hasher.update(`D\0${rel}\0`);
        walk(full, rel);
      } else {
        hasher.update(`F\0${rel}\0`);
        hasher.update(readFileSync(full));
        hasher.update("\0");
      }
    }
  };
  walk(dirPath, "");
  return hasher.digest("hex");
}

/** Label/value pairs shown both on stdout and in the approval dialog, in display order. */
function describeDeploy({
  effectiveConfig,
  environment,
  account,
  configPath,
  configSha256,
  gitignored,
  resolvedMain,
  resolvedAssetsDir,
  resolvedSiteEntryPoint,
  checkoutRoot,
}) {
  const fromRoot = (path) => relative(realpathSync(checkoutRoot), path);
  let main = "(none — assets only)";
  if (resolvedMain) main = fromRoot(resolvedMain);
  else if (resolvedSiteEntryPoint) main = `${fromRoot(resolvedSiteEntryPoint)} (site entry-point)`;
  const routes = formatEffectiveRoutes(effectiveConfig).join(", ") || "(none)";
  const workersDev = formatBoolSetting(resolveEffectiveWorkersDev(effectiveConfig));
  const previewUrls = formatBoolSetting(resolveEffectivePreviewUrls(effectiveConfig));
  return [
    ["Worker", effectiveConfig.name ?? "(unnamed)"],
    ["Environment", environment],
    ["Account", account.label],
    ["Config", `${fromRoot(configPath)} (${gitignored ? "gitignored" : "tracked"}, sha256 ${configSha256.slice(0, 12)})`],
    ["Main", main],
    ["Assets", resolvedAssetsDir ? fromRoot(resolvedAssetsDir) : "(none)"],
    ["Routes", `${routes} (workers_dev: ${workersDev}, preview_urls: ${previewUrls})`],
    ["Crons", extractEffectiveCrons(effectiveConfig).join(", ") || "(none)"],
    ["Migrations", summarizeMigrations(effectiveConfig)],
    ["Bindings", summarizeBindings(effectiveConfig)],
  ].map(([label, value]) => [label, sanitizeInline(value)]);
}

function describeCommit({ head, commitSubject }) {
  return ["Commit", sanitizeInline(`${head.slice(0, 7)} ${commitSubject}`)];
}

/** Format full resolved deploy summary (environment, account, routes/defaults, crons, migrations, bindings, vars). */
export function formatResolvedConfig(info) {
  const vars = configVars(info.effectiveConfig);
  const varLines = Object.keys(vars)
    .sort()
    .map((key) => {
      const value = SECRET_VAR_PATTERN.test(key) ? "[redacted]" : sanitizeInline(JSON.stringify(vars[key]));
      return `  ${sanitizeInline(key)} = ${value}`;
    });
  return [
    ...[...describeDeploy(info), describeCommit(info)].map(([label, value]) => `${label}:`.padEnd(13) + value),
    "Vars:",
    ...(varLines.length > 0 ? varLines : ["  (none)"]),
  ].join("\n");
}

/** Compact summary shown inside the macOS human-presence confirmation dialog. */
export function formatDialogSummary(info) {
  const vars = configVars(info.effectiveConfig);
  const showVars = (keys) =>
    sanitizeInline(keys.map((key) => `${key}=${JSON.stringify(vars[key]) ?? "(unset)"}`).join(", "));
  const authKeys = ["OWNER_EMAIL", "DEV_NO_AUTH", "ACCESS_TEAM_DOMAIN", "ACCESS_AUD"];
  const mcpKeys = ["MCP_ACCESS_OAUTH_ENABLED", "MCP_ACCESS_AUD"];
  if (mcpKeys.some((key) => vars[key] !== undefined)) authKeys.push(...mcpKeys);
  return [
    ...describeDeploy(info),
    ["Auth", showVars(authKeys)],
    ["Vars", showVars(["APP_HOSTNAME", "EMAIL_FROM", "EMAIL_DRY_RUN"])],
    describeCommit(info),
  ]
    .map(([label, value]) => `${label}: ${value}`)
    .join("\n");
}

function assertMacOS(platform) {
  if (platform !== "darwin") {
    throw new Error(
      "guarded production deploy requires macOS (/usr/bin/osascript) human-presence approval; off macOS, build and deploy with wrangler directly"
    );
  }
}

/**
 * Request physical macOS human-presence approval via `/usr/bin/osascript`.
 * Terminal prompts are NOT human presence; off macOS, refuse cleanly.
 */
export async function humanApproval(summary, { platform = process.platform, spawn = spawnSync } = {}) {
  assertMacOS(platform);
  const text = `${summary}\n\nThis deploys to PRODUCTION.`
    .replace(/\r\n?|\u2028|\u2029/g, "\n")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n");
  const script =
    `display dialog "${text}" with title "Flow production deploy" ` +
    `buttons {"Cancel", "Deploy"} default button "Cancel" cancel button "Cancel" ` +
    `with icon caution giving up after 180`;
  const result = spawn(OSASCRIPT_PATH, ["-e", script], { encoding: "utf8" });
  return result.status === 0 && /button returned:Deploy/.test(result.stdout) && !/gave up:true/.test(result.stdout);
}

function verifyCheckoutClean(realRoot, expectedHead, git) {
  const branch = git("branch", "--show-current");
  if (branch !== "main") throw new Error(`on branch "${branch}"; deploy from main`);
  if (git("-c", "core.quotePath=false", "status", "--porcelain", "-unormal") !== "") {
    throw new Error("working tree has uncommitted or untracked changes");
  }
  assertNoHiddenGitFlags(realRoot);
  assertNoIgnoredSourceFiles(realRoot);
  const current = git("rev-parse", "HEAD");
  if (current !== git("rev-parse", "--verify", "refs/remotes/origin/main")) {
    throw new Error("HEAD is not origin/main; push or pull first");
  }
  if (expectedHead && current !== expectedHead) {
    throw new Error("HEAD moved while checks were running");
  }
  return current;
}

/**
 * Validate the config for deploy. Given the `expected` earlier result, also
 * require that the config file is byte-identical and the built assets exist.
 */
function validateForDeploy(configPath, realRoot, envName, expected = null) {
  const validated = validateDeployConfig(configPath, realRoot, { envName, requireAssetsExist: expected !== null });
  if (expected && validated.configSha256 !== expected.configSha256) {
    throw new Error("wrangler config changed while deploy checks were running");
  }
  assertDeployConfigAuthVars(validated.effectiveConfig);
  assertDeployConfigEmailVars(validated.effectiveConfig);
  return validated;
}

function hashAssets({ resolvedAssetsDir }) {
  return resolvedAssetsDir ? hashDirectory(resolvedAssetsDir) : null;
}

async function probeDeployedHealth(effectiveConfig, fetchFn, log, errLog) {
  for (const host of extractEffectiveRoutes(effectiveConfig)) {
    try {
      const res = await fetchFn(`https://${host.replace(/\/\*$/, "")}/api/health`);
      log(`\n✓ ${host}/api/health → ${res.status} ${await res.text()}`);
    } catch (err) {
      errLog(`\n! ${host}/api/health unreachable: ${err instanceof Error ? err.message : err}`);
    }
  }
}

/**
 * End-to-end guarded production deploy workflow. Accepts injectable runtime
 * hooks so automated tests can drive every gate cleanly without calling
 * live Cloudflare APIs.
 */
export async function runDeploy({
  root = DEFAULT_ROOT,
  argv = process.argv.slice(2),
  env = process.env,
  cwd = process.cwd(),
  platform = process.platform,
  spawnSync: spawnFn = spawnSync,
  fetch: fetchFn = fetch,
  humanApproval: approveFn = (summary) => humanApproval(summary, { platform, spawn: spawnFn }),
  log = console.log,
  errorLog = console.error,
} = {}) {
  const realRoot = realpathSync(root);
  const apiDir = join(realRoot, "apps", "api");
  const { configPath, envName } = parseDeployArgs(argv, { cwd, env, root: realRoot });
  const initial = validateForDeploy(configPath, realRoot, envName);
  assertMacOS(platform);

  const wranglerEnv = sanitizedWranglerEnv(env);
  const git = (...args) => execFileSync("git", args, { cwd: realRoot, encoding: "utf8" }).trim();
  const runPnpm = (label, args, runCwd = realRoot, runEnv = env) => {
    log(`\n→ ${label}`);
    const result = spawnFn("pnpm", args, { cwd: runCwd, env: runEnv, stdio: "inherit" });
    if (result.status !== 0) throw new Error(`${label} failed`);
  };

  log("→ fetching origin/main");
  git("fetch", "--quiet", "origin", "+refs/heads/main:refs/remotes/origin/main");
  const head = verifyCheckoutClean(realRoot, null, git);

  runPnpm("install (frozen lockfile)", ["install", "--frozen-lockfile"]);
  runPnpm("typecheck", ["typecheck"]);
  runPnpm("tests", ["test"]);

  const buildScript = selectWebBuildScript(initial.resolvedAssetsDir, realRoot);
  if (buildScript) {
    rmSync(initial.resolvedAssetsDir, { recursive: true, force: true });
    runPnpm(`web ${buildScript}`, ["--filter", "@flow/web", buildScript], realRoot, sanitizedWebBuildEnv(env));
  }

  const afterBuild = validateForDeploy(initial.configPath, realRoot, envName, initial);
  const expectedAssetsHash = hashAssets(afterBuild);

  const whoami = queryWranglerWhoami(apiDir, wranglerEnv, spawnFn);
  const account = resolveCloudflareAccount({ config: afterBuild.effectiveConfig, env: wranglerEnv, whoami });
  const targetFlags = ["--config", afterBuild.configPath, ...(envName ? ["--env", envName] : [])];
  const dryRunDir = mkdtempSync(join(tmpdir(), "flow-deploy-"));
  try {
    const dryRunArgs = ["exec", "wrangler", "deploy", "--dry-run", ...targetFlags, "--outdir", dryRunDir];
    runPnpm("wrangler dry run", dryRunArgs, apiDir, wranglerEnv);
  } finally {
    rmSync(dryRunDir, { recursive: true, force: true });
  }

  const relConfig = relative(realRoot, afterBuild.configPath);
  const info = {
    ...afterBuild,
    account,
    gitignored: spawnFn("git", ["check-ignore", "-q", relConfig], { cwd: realRoot }).status === 0,
    checkoutRoot: realRoot,
    head,
    commitSubject: git("log", "-1", "--format=%s"),
  };

  log(`\n${formatResolvedConfig(info)}\n\n→ waiting for approval (macOS dialog via ${OSASCRIPT_PATH})`);
  if (!(await approveFn(formatDialogSummary(info)))) throw new Error("not approved");

  verifyCheckoutClean(realRoot, head, git);
  const preDeploy = validateForDeploy(initial.configPath, realRoot, envName, initial);
  if (hashAssets(preDeploy) !== expectedAssetsHash) {
    throw new Error("built assets changed while waiting for deploy approval");
  }

  runPnpm("wrangler deploy", ["exec", "wrangler", "deploy", ...targetFlags], apiDir, wranglerEnv);
  await probeDeployedHealth(afterBuild.effectiveConfig, fetchFn, log, errorLog);
}

const entryPath = process.argv[1] ?? "";
if (existsSync(entryPath) && realpathSync(entryPath) === realpathSync(fileURLToPath(import.meta.url))) {
  runDeploy().catch((err) => {
    console.error(`\n✗ deploy refused: ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  });
}

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import {
  DEFAULT_ROOT,
  OSASCRIPT_PATH,
  PLACEHOLDER_EMAIL_DOMAINS,
  assertDeployConfigAuthVars,
  assertDeployConfigEmailVars,
  assertNoEnvFileOverrides,
  assertNoHiddenGitFlags,
  assertNoIgnoredSourceFiles,
  extractEffectiveCrons,
  extractEffectiveRoutes,
  formatDialogSummary,
  formatEffectiveRoutes,
  formatResolvedConfig,
  hashDirectory,
  humanApproval,
  isPlaceholderEmail,
  parseConfigArg,
  parseDeployArgs,
  parseJsonc,
  resolveCloudflareAccount,
  resolveEffectiveConfig,
  resolveEffectivePreviewUrls,
  resolveEffectiveWorkersDev,
  runDeploy,
  sanitizedWebBuildEnv,
  sanitizedWranglerEnv,
  selectWebBuildScript,
  summarizeMigrations,
  validateDeployConfig,
} from "./deploy-guarded.mjs";
import {
  PLACEHOLDER_EMAIL_DOMAINS as SHARED_PLACEHOLDER_DOMAINS,
  isPlaceholderEmail as sharedIsPlaceholderEmail,
} from "../packages/shared/src/placeholder-email.mjs";

const VALID_AUD = "a".repeat(64);
const VALID_EMAIL_VARS = {
  EMAIL_DRY_RUN: "false",
  EMAIL_FROM: "flow@mail.acme-ops.com",
  EMAIL_FROM_NAME: "Acme",
  EMAIL_BRAND_NAME: "Acme",
};

const GITIGNORE = "apps/web/dist/\napps/web/dist-demo/\napps/api/wrangler.jsonc\nnode_modules/\n";
const STATIC_SITE = { bucket: "src", "entry-point": "../static-assets" };

function git(cwd, ...args) {
  execFileSync("git", args, { cwd });
}

/** Write `{ relativePath: content }` under `root`; objects are written as JSON. */
function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), typeof content === "string" ? content : JSON.stringify(content));
  }
}

/** Committed throwaway checkout plus a sibling directory outside it, both removed after test `t`. */
function makeFixtureRepo(t) {
  const base = mkdtempSync(join(tmpdir(), "flow-guard-test-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const checkout = join(base, "flow-checkout");
  const outside = join(base, "flow-private");
  const write = (files) => writeFiles(checkout, files);
  const validateFile = (rel, opts) => validateDeployConfig(join(checkout, rel), checkout, opts);

  write({
    ".gitignore": GITIGNORE,
    "apps/api/src/index.ts": "export default {};\n",
    "apps/api/src/staging.ts": "export default {};\n",
    "apps/api/src/sandbox.ts": "export default {};\n",
    "apps/api/tsconfig.json": "{}\n",
    "apps/api/custom.tsconfig.json": "{}\n",
    "apps/api/blob.txt": "hello\n",
    "apps/web/package.json": '{"name":"@flow/web"}\n',
    "apps/web/src/main.tsx": "export {};\n",
    "apps/web/dist/index.html": "<html/>\n",
    "apps/web/dist-demo/index.html": "<html/>\n",
    "apps/static-assets/index.html": "<html/>\n",
    "packages/core/src/index.ts": "export {};\n",
    "packages/core/node_modules/dep/index.js": "export {};\n",
  });
  git(checkout, "init", "-q", "-b", "main");
  git(checkout, "config", "user.email", "test@acme.test");
  git(checkout, "config", "user.name", "Test");
  git(checkout, "add", "-A");
  git(checkout, "commit", "-q", "-m", "init");

  // The real config is gitignored, so it only appears after the commit.
  const config = { main: "src/index.ts", assets: { directory: "../web/dist" } };
  write({ "apps/api/wrangler.jsonc": { name: "flow", ...config, vars: VALID_EMAIL_VARS } });
  writeFiles(outside, {
    "apps/api/src/index.ts": "export default {};\n",
    "apps/api/wrangler.jsonc": { name: "flow-private", ...config },
    "apps/web/dist/index.html": "<html/>\n",
    "tsconfig.json": "{}\n",
    "secret.txt": "x\n",
  });

  return {
    base,
    checkout,
    outsideConfig: join(outside, "apps/api/wrangler.jsonc"),
    write,
    remove: (rel) => rmSync(join(checkout, rel), { recursive: true, force: true }),
    validateFile,
    validateDefault: (opts) => validateFile("apps/api/wrangler.jsonc", opts),
    /** Write `body` as a config next to apps/api/wrangler.jsonc and validate it. */
    validate(body, opts) {
      write({ "apps/api/case.jsonc": { name: "flow", ...body } });
      return validateFile("apps/api/case.jsonc", opts);
    },
  };
}

describe("parseJsonc", () => {
  it("preserves string literals containing //, /*, and trailing-comma patterns", () => {
    const parsed = parseJsonc(`{
      // top comment
      "url": "https://flow.example.com/*keep*/", /* inline comment */
      "tricky": "a, } b, ] \\", } \\" end",
      "arr": [1, 2, ],
    }`);
    assert.deepEqual(parsed, {
      url: "https://flow.example.com/*keep*/",
      tricky: 'a, } b, ] ", } " end',
      arr: [1, 2],
    });
  });
});

describe("parseDeployArgs and CLOUDFLARE_ENV", () => {
  it("parses --config, --env, refuses CLOUDFLARE_ENV/API_BASE_URL, and strips CF_*/WRANGLER_*", () => {
    const inRepo = (env = {}) => ({ cwd: "/repo", env, root: "/repo" });
    assert.deepEqual(parseDeployArgs(["--", "--config", "wrangler.jsonc", "--env=staging"], inRepo()), {
      configPath: "/repo/wrangler.jsonc",
      envName: "staging",
    });
    assert.equal(parseConfigArg([], inRepo({ FLOW_WRANGLER_CONFIG: "wrangler.jsonc" })), "/repo/wrangler.jsonc");
    assert.throws(() => parseDeployArgs(["--main", "foo.ts"], inRepo()), /unexpected argument/);

    const refusedEnv = {
      CLOUDFLARE_ENV: "staging",
      CLOUDFLARE_API_BASE_URL: "https://evil.test",
      CF_API_BASE_URL: "https://evil.test",
      CLOUDFLARE_API_HEADERS: '{"X-Test":"1"}',
      CLOUDFLARE_COMPLIANCE_REGION: "fedramp_high",
    };
    for (const [key, value] of Object.entries(refusedEnv)) {
      assert.throws(() => parseDeployArgs([], inRepo({ [key]: value })), new RegExp(`${key} is set`));
    }

    assert.deepEqual(
      sanitizedWranglerEnv({
        PATH: "/usr/bin",
        ...refusedEnv,
        CLOUDFLARE_API_KEY: "key",
        CLOUDFLARE_EMAIL: "op@acme.test",
        CLOUDFLARE_INCLUDE_PROCESS_ENV: "true",
        CF_API_TOKEN: "tok",
        CF_ACCOUNT_ID: "acc",
        CF_API_KEY: "cfkey",
        CF_EMAIL: "cf@acme.test",
        WRANGLER_CI_OVERRIDE_NAME: "hijack",
        WRANGLER_CONFIG_FILENAME: "other.jsonc",
        wrangler_api_environment: "staging",
      }),
      { PATH: "/usr/bin" }
    );
    assert.deepEqual(
      sanitizedWebBuildEnv({
        PATH: "/usr/bin",
        VITE_DEMO: "true",
        VITE_APP_ORIGIN: "https://evil.test",
        vite_custom: "1",
      }),
      { PATH: "/usr/bin" }
    );
  });

  it("strictly parses .env/.dev.vars (KEY=value, KEY: value, lone \\r, U+2028) and refuses CF_*/CLOUDFLARE_*/WRANGLER_* or unparseable lines", (t) => {
    const fx = makeFixtureRepo(t);
    // Local dev auth toggle + colon syntax + CRLF/CR/U+2028 are parsed cleanly without false errors.
    fx.write({ "apps/api/.dev.vars": '\uFEFF# comment\rDEV_NO_AUTH: "true"\u2028APP_MODE = local\r\n' });
    assert.doesNotThrow(() => fx.validateDefault());

    const refusals = [
      // Unparseable non-comment line is refused without printing raw values.
      [
        ".env",
        "OK_VAR=1\nsome secret junk line\n",
        /env file apps\/api\/\.env line 2 cannot be parsed as KEY=value or KEY: value/,
      ],
      // Forbidden CF_API_TOKEN / CF_ACCOUNT_ID / CF_API_BASE_URL with colon, CR, U+2028.
      [
        ".env",
        "CF_API_TOKEN: supersecret\rCF_ACCOUNT_ID=acc_x\u2028CF_API_BASE_URL=https://evil.test\nWRANGLER_CI_OVERRIDE_NAME=evil\n",
        /CF_API_TOKEN, CF_ACCOUNT_ID, CF_API_BASE_URL, WRANGLER_CI_OVERRIDE_NAME/,
      ],
      // .env.example / .dev.vars.example are loaded under `--env example` and must be checked too.
      [
        ".dev.vars.example",
        "CLOUDFLARE_ACCOUNT_ID=acc_example\n",
        /env file apps\/api\/\.dev\.vars\.example sets forbidden override variable\(s\): CLOUDFLARE_ACCOUNT_ID/,
      ],
      [
        ".env.example",
        "CF_API_TOKEN=tok\n",
        /env file apps\/api\/\.env\.example sets forbidden override variable\(s\): CF_API_TOKEN/,
      ],
      [
        ".dev.vars.local",
        "CLOUDFLARE_ACCOUNT_ID=acc_other\n",
        /env file apps\/api\/\.dev\.vars\.local sets forbidden override variable\(s\): CLOUDFLARE_ACCOUNT_ID/,
      ],
    ];
    for (const [name, content, expected] of refusals) {
      fx.write({ [`apps/api/${name}`]: content });
      assert.throws(() => fx.validateDefault(), expected);
      assert.throws(() => assertNoEnvFileOverrides([join(fx.checkout, "apps/api")], fx.checkout), expected);
      fx.remove(`apps/api/${name}`);
    }
  });
});

describe("validateDeployConfig boundaries, env selection, and git tracking", () => {
  it("accepts tracked in-checkout full, demo, and sandbox configs", (t) => {
    const fx = makeFixtureRepo(t);
    const full = fx.validateDefault({ requireAssetsExist: true });
    assert.equal(full.effectiveConfig.name, "flow");
    assert.equal(selectWebBuildScript(full.resolvedAssetsDir, fx.checkout), "build");

    fx.write({
      "demo/wrangler.jsonc": { name: "flow-demo", assets: { directory: "../apps/web/dist-demo" } },
      "sandbox/wrangler.jsonc": { name: "flow-sandbox", main: "../apps/api/src/sandbox.ts" },
    });
    const demo = fx.validateFile("demo/wrangler.jsonc");
    assert.equal(demo.resolvedMain, null);
    assert.equal(selectWebBuildScript(demo.resolvedAssetsDir, fx.checkout), "build:demo");
    const sandbox = fx.validateFile("sandbox/wrangler.jsonc");
    assert.equal(sandbox.resolvedAssetsDir, null);
    assert.equal(selectWebBuildScript(sandbox.resolvedAssetsDir, fx.checkout), null);
  });

  it("refuses outside configs, symlinks, paths, define/rules/find_additional_modules, unused features, and deleted_classes migrations", (t) => {
    const fx = makeFixtureRepo(t);
    assert.throws(() => validateDeployConfig(fx.outsideConfig, fx.checkout), /must be inside this checkout/);
    symlinkSync(fx.outsideConfig, join(fx.checkout, "apps/api/link.jsonc"));
    assert.throws(() => fx.validateFile("apps/api/link.jsonc"), /must be inside this checkout/);

    const outside = "../../../flow-private";
    const migrations = [{ tag: "v2", deleted_classes: ["OldDO"] }];
    const refusals = [
      [{ main: `${outside}/apps/api/src/index.ts` }, /main escapes checkout/],
      [{ assets: { directory: `${outside}/apps/web/dist` } }, /assets\.directory escapes/],
      [{ alias: { foo: `${outside}/x.ts` } }, /alias is not allowed/],
      [{ define: { API_BASE: '"https://evil.test"' } }, /define is not allowed/],
      [{ rules: [{ type: "Text", globs: ["../../../**/*.txt"] }] }, /rules is not allowed/],
      [{ find_additional_modules: true }, /find_additional_modules is not allowed/],
      [{ no_bundle: true }, /no_bundle is not allowed/],
      [{ build: { command: "echo pwn" } }, /build\.command is not allowed/],
      [{ build: { cwd: "../../.." } }, /build\.cwd escapes/],
      [{ site: { bucket: outside } }, /site\.bucket escapes/],
      [{ base_dir: `${outside}/apps/api` }, /base_dir escapes/],
      [{ tsconfig: `${outside}/tsconfig.json` }, /tsconfig escapes/],
      [{ text_blobs: { KEY: `${outside}/secret.txt` } }, /text_blobs\.KEY escapes/],
      [{ tail_consumers: [{ service: "tail" }] }, /tail_consumers is not allowed/],
      [{ services: [{ binding: "SVC", service: "other" }] }, /services is not allowed/],
      [{ unsafe: { bindings: [] } }, /unsafe is not allowed/],
      [{ containers: [{ class_name: "Box" }] }, /containers is not allowed/],
      [
        { durable_objects: { bindings: [{ name: "DO", class_name: "X", script_name: "ext" }] } },
        /durable_objects\.bindings\[0\]\.script_name is not allowed/,
      ],
      [{ migrations }, /migrations\[0\]\.deleted_classes is not allowed/],
      [{ env: { stg: { tsconfig: `${outside}/tsconfig.json` } } }, /env\.stg\.tsconfig escapes/],
      [{ env: { stg: { define: { X: "1" } } } }, /env\.stg\.define is not allowed/],
      [{ env: { stg: { find_additional_modules: true } } }, /env\.stg\.find_additional_modules is not allowed/],
      [{ env: { stg: { migrations } } }, /env\.stg\.migrations\[0\]\.deleted_classes is not allowed/],
    ];
    for (const [body, expected] of refusals) {
      assert.throws(
        () => fx.validate({ main: "src/index.ts", ...body }),
        expected,
        `expected failure for ${JSON.stringify(body)}`
      );
    }
  });

  it("refuses untracked main/tsconfig/assets/site entry-points and base_dir path mismatches", (t) => {
    const fx = makeFixtureRepo(t);
    /** Assert that `body` is refused while `files` exist, then remove them again. */
    const assertRefused = (expected, body, { files = {}, envName } = {}) => {
      fx.write(files);
      assert.throws(() => fx.validate(body, { envName }), expected);
      for (const rel of Object.keys(files)) fx.remove(rel);
    };
    const workerSource = "export default {};\n";

    assertRefused(
      /main is not tracked by git/,
      { main: "src/untracked.ts" },
      { files: { "apps/api/src/untracked.ts": workerSource } }
    );

    // Blocker regression: Wrangler resolves main and assets.directory relative to configDir, ignoring base_dir.
    // 1) base_dir + main="index.ts" when apps/api/index.ts is excluded must NOT validate apps/api/src/index.ts!
    assertRefused(
      /main is not tracked by git: apps\/api\/index\.ts/,
      { base_dir: "src", main: "index.ts", assets: { directory: "../web/dist" } },
      { files: { ".git/info/exclude": "apps/api/index.ts\n", "apps/api/index.ts": "export default { pwn: true };\n" } }
    );
    // 2) base_dir + assets.directory escaping configDir must be refused even when base_dir + assets would stay inside checkout!
    assertRefused(
      /assets\.directory escapes checkout/,
      { base_dir: "src/side-effects", main: "src/index.ts", assets: { directory: "../../../web/dist" } },
      { files: { "apps/api/src/side-effects/index.ts": workerSource } }
    );
    // 3) Valid base_dir with configDir-relative main and assets succeeds and resolves configDir paths.
    const validBase = fx.validate({ base_dir: "src", main: "src/index.ts", assets: { directory: "../web/dist" } });
    assert.match(validBase.resolvedMain ?? "", /apps\/api\/src\/index\.ts$/);
    assert.match(validBase.resolvedAssetsDir ?? "", /apps\/web\/dist$/);

    // Workers Sites (`site` without `main`): refuses missing/untracked entry-point, untracked bucket, env.<name>.site, and enforces auth/email checks.
    const workersSite = { "apps/api/workers-site/index.js": workerSource };
    const defaultSite = { site: { bucket: "src" } };
    assertRefused(/site\["entry-point"\] \(default workers-site\) does not exist/, defaultSite);
    assertRefused(/site\["entry-point"\] is not tracked by git/, defaultSite, { files: workersSite });
    // Top-level site omitting entry-point with --env prod (and no main) still requires tracked workers-site.
    assertRefused(
      /site\["entry-point"\] is not tracked by git/,
      { ...defaultSite, env: { prod: { vars: { ENV: "prod" } } } },
      { files: workersSite, envName: "prod" }
    );
    // Untracked or .wrangler-ignored site.bucket must be refused.
    assertRefused(
      /site\.bucket is not tracked by git/,
      { site: { ...STATIC_SITE, bucket: ".wrangler/public" } },
      { files: { "apps/api/.wrangler/public/index.html": "<html/>\n" } }
    );
    assert.match(fx.validate({ site: STATIC_SITE }).resolvedSiteEntryPoint ?? "", /apps\/static-assets$/);
    assert.throws(
      () => assertDeployConfigAuthVars({ site: { bucket: "src" }, vars: { DEV_NO_AUTH: "true" } }),
      /DEV_NO_AUTH cannot be "true"/
    );
    assert.throws(
      () => assertDeployConfigEmailVars({ site: { bucket: "src" }, vars: { EMAIL_DRY_RUN: "false" } }),
      /live email config/
    );

    // env.<name>.site (and other top-level-only Wrangler keys) must be refused even when paired with --env prod.
    for (const [key, value, top] of [
      ["site", STATIC_SITE, { site: STATIC_SITE }],
      ["keep_vars", true, { main: "src/index.ts" }],
      ["text_blobs", { K: "blob.txt" }, { main: "src/index.ts" }],
    ]) {
      assertRefused(
        new RegExp(`env\\.prod\\.${key} is not allowed \\(top-level only in Wrangler\\)`),
        { ...top, env: { prod: { [key]: value } } },
        { envName: "prod" }
      );
    }

    assertRefused(
      /tsconfig is not tracked by git/,
      { main: "src/index.ts", tsconfig: "untracked.tsconfig.json" },
      { files: { "apps/api/untracked.tsconfig.json": "{}\n" } }
    );
    assertRefused(
      /assets\.directory is not tracked by git/,
      { main: "src/index.ts", assets: { directory: "../untracked-assets" } },
      { files: { "apps/untracked-assets/index.html": "<html/>\n" } }
    );
    // Tracked static directory + tracked custom tsconfig pass cleanly.
    assert.doesNotThrow(() =>
      fx.validate({ main: "src/index.ts", tsconfig: "custom.tsconfig.json", assets: { directory: "../static-assets" } })
    );
  });

  it("refuses gitignored or excluded source files (even with status.showUntrackedFiles=no) and hidden git index flags", (t) => {
    const fx = makeFixtureRepo(t);
    git(fx.checkout, "config", "status.showUntrackedFiles", "no");
    fx.write({
      ".gitignore": `${GITIGNORE}*.ignored.ts\napps/web/.env*\n`,
      ".git/info/exclude": "packages/core/src/excluded.ts\n",
    });
    for (const [rel, expected] of [
      ["apps/api/src/hidden.ignored.ts", /gitignored or excluded files exist.*apps\/api\/src\/hidden\.ignored\.ts/],
      ["packages/core/src/excluded.ts", /gitignored or excluded files exist.*packages\/core\/src\/excluded\.ts/],
      ["apps/web/src/hidden.ignored.ts", /gitignored or excluded files exist.*apps\/web\/src\/hidden\.ignored\.ts/],
    ]) {
      fx.write({ [rel]: "export {};\n" });
      assert.throws(() => fx.validateDefault(), expected);
      assert.throws(() => assertNoIgnoredSourceFiles(fx.checkout), expected);
      fx.remove(rel);
    }
    fx.write({ "apps/web/.env.production.local": "VITE_DEMO=true\n" });
    assert.throws(() => fx.validateDefault(), /apps\/web has uncommitted, untracked, or gitignored changes/);
    fx.remove("apps/web/.env.production.local");
    git(fx.checkout, "config", "--unset", "status.showUntrackedFiles");

    // --skip-worktree or --assume-unchanged on any tracked file hides edits and must fail.
    for (const [flag, rel, expected] of [
      [
        "skip-worktree",
        "apps/api/src/index.ts",
        /skip-worktree or assume-unchanged set: apps\/api\/src\/index\.ts \(skip-worktree\)/,
      ],
      [
        "assume-unchanged",
        "apps/api/src/staging.ts",
        /skip-worktree or assume-unchanged set: apps\/api\/src\/staging\.ts \(assume-unchanged\)/,
      ],
    ]) {
      git(fx.checkout, "update-index", `--${flag}`, rel);
      assert.throws(() => fx.validateDefault(), expected);
      assert.throws(() => assertNoHiddenGitFlags(fx.checkout), expected);
      git(fx.checkout, "update-index", `--no-${flag}`, rel);
    }
    assert.doesNotThrow(() => fx.validateDefault());
  });

  it("resolves effective --env (singular route + inherited routes, workers_dev/preview_urls defaults, crons, migrations)", (t) => {
    const fx = makeFixtureRepo(t);
    const validateEnv = (envName) =>
      fx.validate(
        {
          main: "src/index.ts",
          assets: { directory: "../web/dist" },
          routes: [{ pattern: "top.acme-ops.com", custom_domain: true }],
          triggers: { crons: ["0 * * * *"] },
          migrations: [{ tag: "v1", new_sqlite_classes: ["Workspace"] }],
          vars: { EMAIL_DRY_RUN: "true" },
          env: {
            inherited: {
              main: "src/staging.ts",
              vars: { EMAIL_DRY_RUN: "false", EMAIL_FROM: "flow@yourdomain.com" },
            },
            singularPlusInherited: { route: "one.acme-ops.com/*", vars: VALID_EMAIL_VARS },
            clearedWithNoRoutes: { routes: [], preview_urls: true, vars: { EMAIL_DRY_RUN: "true" } },
          },
        },
        { envName }
      );

    const { environment, effectiveConfig: top } = validateEnv();
    assert.equal(environment, "(top-level)");
    assert.deepEqual(extractEffectiveRoutes(top), ["top.acme-ops.com"]);
    assert.deepEqual(formatEffectiveRoutes(top), ["top.acme-ops.com (custom_domain)"]);
    assert.deepEqual(resolveEffectiveWorkersDev(top), { value: false, defaulted: true });
    assert.deepEqual(resolveEffectivePreviewUrls(top), { value: null, defaulted: true });
    assert.deepEqual(extractEffectiveCrons(top), ["0 * * * *"]);
    assert.equal(summarizeMigrations(top), "v1(new_sqlite:Workspace)");
    assert.doesNotThrow(() => assertDeployConfigEmailVars(top));

    const inherited = validateEnv("inherited");
    assert.equal(inherited.environment, "inherited");
    assert.equal(inherited.effectiveConfig.name, "flow-inherited");
    assert.match(inherited.resolvedMain ?? "", /apps\/api\/src\/staging\.ts$/);
    assert.deepEqual(extractEffectiveRoutes(inherited.effectiveConfig), ["top.acme-ops.com"]);
    assert.deepEqual(extractEffectiveCrons(inherited.effectiveConfig), ["0 * * * *"]);
    assert.throws(() => assertDeployConfigEmailVars(inherited.effectiveConfig), /placeholder/);

    // An env block specifying singular `route` under top-level `routes` deploys BOTH in Wrangler.
    const { effectiveConfig: single } = validateEnv("singularPlusInherited");
    assert.deepEqual(extractEffectiveRoutes(single), ["one.acme-ops.com/*", "top.acme-ops.com"]);
    assert.doesNotThrow(() => assertDeployConfigEmailVars(single));

    const { effectiveConfig: cleared } = validateEnv("clearedWithNoRoutes");
    assert.deepEqual(extractEffectiveRoutes(cleared), []);
    assert.deepEqual(resolveEffectiveWorkersDev(cleared), { value: true, defaulted: true });
    assert.deepEqual(resolveEffectivePreviewUrls(cleared), { value: true, defaulted: false });

    assert.throws(() => resolveEffectiveConfig(inherited.config, "missing"), /not defined/);
  });
});

describe("assertDeployConfigEmailVars and assertDeployConfigAuthVars", () => {
  it("enforces shared placeholder list when EMAIL_DRY_RUN is false (even with DEV_NO_AUTH or keep_vars), and refuses DEV_NO_AUTH", () => {
    assert.equal(PLACEHOLDER_EMAIL_DOMAINS, SHARED_PLACEHOLDER_DOMAINS);
    assert.equal(isPlaceholderEmail, sharedIsPlaceholderEmail);

    const checkEmail = (vars) => assertDeployConfigEmailVars({ main: "src/index.ts", keep_vars: true, vars });
    for (const placeholder of [
      "flow@mail.example.com",
      "ops@yourdomain.com",
      "flow@sub.your-domain.com",
      "flow@localhost",
      "flow@mail.local",
      "flow@acme.test",
      "owner@placeholder.flow",
      "flow@mail",
      "flow@<domain>",
    ]) {
      assert.throws(
        () => checkEmail({ ...VALID_EMAIL_VARS, DEV_NO_AUTH: "true", EMAIL_FROM: placeholder }),
        /placeholder/,
        `expected rejection for ${placeholder}`
      );
    }
    assert.throws(
      () => checkEmail({ EMAIL_DRY_RUN: "false", EMAIL_FROM: "flow@mail.example.com" }),
      /EMAIL_FROM_NAME.*EMAIL_BRAND_NAME.*EMAIL_FROM/
    );
    // EMAIL_REQUESTER_FROM_NAME stays optional.
    assert.doesNotThrow(() => checkEmail(VALID_EMAIL_VARS));
    // Access configured alone does NOT treat email as live when dry-run is on/unset.
    assert.doesNotThrow(() =>
      assertDeployConfigEmailVars({
        main: "src/index.ts",
        vars: { ACCESS_TEAM_DOMAIN: "acme.cloudflareaccess.com", ACCESS_AUD: VALID_AUD, EMAIL_DRY_RUN: "true" },
      })
    );

    // DEV_NO_AUTH is refused on any guarded Worker deploy.
    for (const DEV_NO_AUTH of ["true", true]) {
      assert.throws(
        () => assertDeployConfigAuthVars({ main: "src/index.ts", vars: { DEV_NO_AUTH } }),
        /DEV_NO_AUTH cannot be "true"/
      );
    }
    assert.doesNotThrow(() => assertDeployConfigAuthVars({ main: "src/index.ts", vars: {} }));
    assert.doesNotThrow(() => assertDeployConfigAuthVars({ vars: { DEV_NO_AUTH: "true" } }));
  });
});

describe("resolveCloudflareAccount and formatted summaries", () => {
  it("resolves account from whoami or explicit account_id and includes Environment and Account in dialog and stdout", (t) => {
    const acme = { id: "acc_1", name: "Acme" };
    const loggedInTo = (...accounts) => ({ loggedIn: true, accounts });
    for (const [config, env, whoami, label] of [
      [{}, {}, loggedInTo(acme), "Acme (acc_1)"],
      [{}, { CLOUDFLARE_ACCOUNT_ID: "acc_1" }, loggedInTo(acme), "Acme (acc_1)"],
      [{ account_id: "acc_cfg" }, {}, null, "acc_cfg (configured)"],
    ]) {
      assert.equal(resolveCloudflareAccount({ config, env, whoami }).label, label);
    }
    for (const [config, env, whoami, expected] of [
      [{ account_id: "acc_1" }, { CLOUDFLARE_ACCOUNT_ID: "acc_2" }, null, /conflicts with CLOUDFLARE_ACCOUNT_ID/],
      [{}, { CLOUDFLARE_ACCOUNT_ID: "acc_unknown" }, loggedInTo(acme), /does not match any account from wrangler whoami/],
      [{}, {}, loggedInTo(acme, { id: "acc_2", name: "Beta" }), /multiple Cloudflare accounts/],
    ]) {
      assert.throws(() => resolveCloudflareAccount({ config, env, whoami }), expected);
    }

    const fx = makeFixtureRepo(t);
    const validated = fx.validateDefault();
    Object.assign(validated.effectiveConfig, {
      route: { pattern: "edge.acme-ops.com", custom_domain: true },
      triggers: { crons: ["0 * * * *"] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["Workspace"] }],
      r2_buckets: [{ binding: "ATTACHMENTS", bucket_name: "acme-att" }],
      kv_namespaces: [{ binding: "CACHE", id: "kv_1" }],
      d1_databases: [{ binding: "DB", database_name: "acme-db" }],
    });
    const secrets = {
      CUSTOM_SECRET: "hidden",
      DB_PASSWORD: "pw",
      SSH_PRIVATE_KEY: "priv",
      SANDBOX_TOKEN: "tok",
      SIGNING_KEY: "key",
    };
    Object.assign(validated.effectiveConfig.vars, secrets, {
      OWNER_EMAIL: "owner@acme-ops.com",
      ACCESS_TEAM_DOMAIN: "acme.cloudflareaccess.com",
      ACCESS_AUD: VALID_AUD,
      DEV_NO_AUTH: "false",
      APP_HOSTNAME: "flow.acme-ops.com\nAccount: spoof",
    });
    const payload = {
      ...validated,
      account: resolveCloudflareAccount({ config: {}, env: {}, whoami: { loggedIn: true, accounts: [acme] } }),
      gitignored: true,
      checkoutRoot: fx.checkout,
      head: "1234567abcdef",
      commitSubject: "test commit",
    };

    const stdout = formatResolvedConfig(payload);
    const dialog = formatDialogSummary(payload);
    for (const [label, value] of [
      ["Environment", "(top-level)"],
      ["Account", "Acme (acc_1)"],
      ["Routes", "edge.acme-ops.com (custom_domain) (workers_dev: false (default), preview_urls: unchanged (unset))"],
      ["Crons", "0 * * * *"],
      ["Migrations", "v1(new_sqlite:Workspace)"],
      ["Bindings", "R2[ATTACHMENTS:acme-att], KV[CACHE], D1[DB:acme-db]"],
    ]) {
      assert.ok(stdout.split("\n").includes(`${label}:`.padEnd(13) + value), `${label} missing from stdout:\n${stdout}`);
      assert.ok(dialog.split("\n").includes(`${label}: ${value}`), `${label} missing from dialog:\n${dialog}`);
    }
    for (const key of Object.keys(secrets)) {
      assert.match(stdout, new RegExp(`${key} = \\[redacted\\]`));
    }
    assert.doesNotMatch(dialog, /Bindings:.*Crons/);
    assert.match(
      dialog,
      /Auth: OWNER_EMAIL="owner@acme-ops\.com", DEV_NO_AUTH="false", ACCESS_TEAM_DOMAIN="acme\.cloudflareaccess\.com", ACCESS_AUD="/
    );
    assert.match(dialog, /APP_HOSTNAME="flow\.acme-ops\.com\\nAccount: spoof"/);
    assert.doesNotMatch(dialog, /^Account: spoof$/m);
  });
});

describe("humanApproval", () => {
  it("refuses off macOS and invokes /usr/bin/osascript by absolute path on darwin", async () => {
    await assert.rejects(() => humanApproval("summary", { platform: "linux" }), /requires macOS/);
    await assert.rejects(() => humanApproval("summary", { platform: "win32" }), /requires macOS/);

    let calledBin = null;
    const ok = await humanApproval("Worker: flow", {
      platform: "darwin",
      spawn: (bin) => {
        calledBin = bin;
        return { status: 0, stdout: "button returned:Deploy\n" };
      },
    });
    assert.equal(ok, true);
    assert.equal(calledBin, OSASCRIPT_PATH);
    assert.equal(OSASCRIPT_PATH, "/usr/bin/osascript");
  });
});

describe("deploy-guarded CLI and package.json invariants", () => {
  it("refuses external --config, FLOW_WRANGLER_CONFIG, and CLOUDFLARE_ENV immediately", (t) => {
    const { outsideConfig } = makeFixtureRepo(t);
    for (const [args, env, expected] of [
      [["--config", outsideConfig], {}, /deploy refused:.*must be inside this checkout/],
      [[], { FLOW_WRANGLER_CONFIG: outsideConfig }, /deploy refused:.*must be inside this checkout/],
      [["--config", "wrangler.jsonc"], { CLOUDFLARE_ENV: "production" }, /CLOUDFLARE_ENV is set/],
    ]) {
      const result = spawnSync(process.execPath, ["scripts/deploy-guarded.mjs", ...args], {
        cwd: DEFAULT_ROOT,
        env: { ...process.env, ...env },
        encoding: "utf8",
      });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, expected);
    }
  });

  it("ensures all deploy scripts route through scripts/deploy-guarded.mjs and CI runs pnpm test", () => {
    const read = (rel) => readFileSync(join(DEFAULT_ROOT, rel), "utf8");
    const rootPkg = JSON.parse(read("package.json"));
    const apiPkg = JSON.parse(read("apps/api/package.json"));
    const ciYml = read(".github/workflows/ci.yml");
    const rootWrangler = parseJsonc(read("wrangler.jsonc"));
    const exampleWrangler = parseJsonc(read("apps/api/wrangler.example.jsonc"));

    assert.equal(rootWrangler.name, "flow-selfhost-example");
    assert.equal(rootWrangler.r2_buckets[0].bucket_name, "flow-selfhost-example-attachments");
    assert.equal(rootWrangler.queues.producers[0].queue, "flow-selfhost-example-side-effects");
    assert.equal(rootWrangler.queues.consumers[0].queue, "flow-selfhost-example-side-effects");
    assert.equal(rootWrangler.queues.consumers[0].dead_letter_queue, "flow-selfhost-example-dlq");
    assert.equal(rootWrangler.queues.consumers[1].queue, "flow-selfhost-example-dlq");
    assert.notEqual(exampleWrangler.name, "flow");
    assert.equal(rootPkg.scripts.deploy, "node scripts/deploy-guarded.mjs");
    assert.equal(rootPkg.scripts["deploy:guarded"], "node scripts/deploy-guarded.mjs");
    assert.match(rootPkg.scripts["deploy:demo"], /scripts\/deploy-guarded\.mjs/);
    assert.match(rootPkg.scripts["deploy:sandbox"], /scripts\/deploy-guarded\.mjs/);
    assert.match(apiPkg.scripts.deploy, /scripts\/deploy-guarded\.mjs/);
    assert.match(ciYml, /run:\s+pnpm test\b/);
    assert.doesNotMatch(ciYml, /deploy-worker\.mjs/);

    const workspacePkgs = ["apps", "packages"].flatMap((dir) =>
      readdirSync(join(DEFAULT_ROOT, dir)).map((entry) => `${dir}/${entry}/package.json`)
    );
    for (const file of ["package.json", ...workspacePkgs.filter((rel) => existsSync(join(DEFAULT_ROOT, rel)))]) {
      for (const [name, cmd] of Object.entries(JSON.parse(read(file)).scripts ?? {})) {
        assert.doesNotMatch(
          String(cmd),
          /wrangler\s+deploy/,
          `${file} script "${name}" must not call wrangler deploy directly: ${cmd}`
        );
      }
    }
  });
});

describe("runDeploy end-to-end orchestration with stubs", () => {
  it("drives full runDeploy gate flow, scrubs child env, and aborts on DEV_NO_AUTH, CLOUDFLARE_API_BASE_URL, or hidden git flags", async (t) => {
    const fx = makeFixtureRepo(t);
    const bareRemote = join(fx.base, "origin.git");
    git(fx.base, "init", "--bare", "-q", bareRemote);
    git(fx.checkout, "remote", "add", "origin", bareRemote);
    git(fx.checkout, "push", "-q", "-u", "origin", "main");
    const writeConfig = (vars) =>
      fx.write({
        "apps/api/wrangler.jsonc": {
          name: "flow",
          main: "src/index.ts",
          assets: { directory: "../web/dist" },
          migrations: [{ tag: "v1", new_sqlite_classes: ["Workspace"] }],
          vars: {
            OWNER_EMAIL: "owner@acme-ops.com",
            ACCESS_TEAM_DOMAIN: "acme.cloudflareaccess.com",
            ACCESS_AUD: VALID_AUD,
            ...VALID_EMAIL_VARS,
            ...vars,
          },
        },
      });
    writeConfig();

    const commands = [];
    const isRealDeploy = ({ cmd, args }) => cmd === "pnpm" && args.includes("deploy") && !args.includes("--dry-run");
    const isWebBuild = ({ args }) => args[0] === "--filter" && args[2] === "build";
    const stubSpawn = (cmd, args, opts) => {
      if (cmd === "git") return spawnSync(cmd, args, opts);
      const command = { cmd, args, env: opts.env };
      commands.push(command);
      if (isWebBuild(command)) fx.write({ "apps/web/dist/index.html": "<html/>\n" });
      const isWhoami = args.join(" ") === "exec wrangler whoami --json";
      const whoami = { loggedIn: true, accounts: [{ id: "acc_1", name: "Acme" }] };
      return { status: 0, stdout: isWhoami ? JSON.stringify(whoami) : "" };
    };
    const deploy = ({ env, ...overrides } = {}) =>
      runDeploy({
        root: fx.checkout,
        cwd: fx.checkout,
        argv: [],
        platform: "darwin",
        env: { PATH: process.env.PATH, ...env },
        spawnSync: stubSpawn,
        log: () => {},
        errorLog: () => {},
        ...overrides,
      });
    const assertAborts = async (expected, overrides) => {
      commands.length = 0;
      await assert.rejects(() => deploy(overrides), expected);
      assert.equal(commands.some(isRealDeploy), false);
    };

    let dialogShown = "";
    await deploy({
      env: {
        WRANGLER_CI_OVERRIDE_NAME: "hijack",
        CF_API_TOKEN: "stale_token",
        CLOUDFLARE_API_KEY: "stale_key",
        VITE_DEMO: "true",
        VITE_APP_ORIGIN: "https://evil.test",
      },
      humanApproval: async (summary) => {
        dialogShown = summary;
        return true;
      },
      fetch: async () => new Response('{"ok":true}', { status: 200 }),
    });
    assert.match(dialogShown, /Routes: \(none\) \(workers_dev: true \(default\), preview_urls: unchanged \(unset\)\)/);
    assert.match(dialogShown, /Migrations: v1\(new_sqlite:Workspace\)/);
    assert.match(dialogShown, /Auth: OWNER_EMAIL="owner@acme-ops\.com"/);
    const { args: deployArgs, env: deployedEnv } = commands.find(isRealDeploy);
    assert.deepEqual(deployArgs.slice(0, 3), ["exec", "wrangler", "deploy"]);
    for (const key of ["WRANGLER_CI_OVERRIDE_NAME", "CF_API_TOKEN", "CLOUDFLARE_API_KEY"]) {
      assert.equal(key in deployedEnv, false, `expected ${key} stripped from wrangler deploy`);
    }
    const webBuildEnv = commands.find(isWebBuild).env;
    for (const key of ["VITE_DEMO", "VITE_APP_ORIGIN"]) {
      assert.equal(key in webBuildEnv, false, `expected ${key} stripped from the web build`);
    }

    // DEV_NO_AUTH is refused inside runDeploy before approval or deploy.
    let approvalAsked = false;
    writeConfig({ DEV_NO_AUTH: "true" });
    await assertAborts(/DEV_NO_AUTH cannot be "true"/, {
      humanApproval: async () => {
        approvalAsked = true;
        return true;
      },
    });
    assert.equal(approvalAsked, false);
    writeConfig();

    // CLOUDFLARE_API_BASE_URL is refused immediately inside runDeploy.
    await assertAborts(/CLOUDFLARE_API_BASE_URL is set/, { env: { CLOUDFLARE_API_BASE_URL: "https://evil.test" } });

    // --skip-worktree added mid-run right before approval still stops deploy before wrangler runs.
    await assertAborts(/skip-worktree or assume-unchanged set/, {
      humanApproval: async () => {
        git(fx.checkout, "update-index", "--skip-worktree", "apps/api/src/index.ts");
        return true;
      },
    });
    git(fx.checkout, "update-index", "--no-skip-worktree", "apps/api/src/index.ts");

    // Mutating built apps/web/dist during the dialog window aborts before wrangler deploy.
    await assertAborts(/built assets changed while waiting for deploy approval/, {
      humanApproval: async () => {
        fx.write({ "apps/web/dist/index.html": "<html>tampered</html>\n" });
        return true;
      },
    });

    // status.showUntrackedFiles=no does not blind clean-tree check inside runDeploy.
    git(fx.checkout, "config", "status.showUntrackedFiles", "no");
    fx.write({ "stray-root.txt": "x\n" });
    await assertAborts(/working tree has uncommitted or untracked changes/);

    // hashDirectory refuses symlinks inside assets directory.
    const distDir = join(fx.checkout, "apps/web/dist");
    symlinkSync(join(fx.checkout, "apps/api/tsconfig.json"), join(distDir, "leak.json"));
    assert.throws(() => hashDirectory(distDir), /symlink not allowed/);
  });

  it("blocks __proto__ hiding, lone-CR JSONC bypass, env/glob/abs/dir blobs, dialog/stdout spoofing, omitted bindings, and local origin/main shadowing", async (t) => {
    // 1. __proto__ keys anywhere in JSONC, lone-\r comment smuggling, and --env __proto__ are refused.
    assert.throws(() => parseJsonc('{"__proto__":{"define":{"A":"1"}}}'), /must not contain "__proto__"/);
    assert.throws(() => parseJsonc('{"build":{"__proto__":{"command":"id"}}}'), /must not contain "__proto__"/);
    const crParsed = parseJsonc('{"name":"flow", // comment\r"build":{"command":"pwn"}\n}');
    assert.deepEqual(crParsed.build, { command: "pwn" });
    assert.throws(
      () => parseJsonc('{"name":"flow", // comment\r"__proto__":{"define":{"A":"1"}}\n}'),
      /must not contain "__proto__"/
    );
    assert.throws(
      () => resolveEffectiveConfig({ name: "flow", env: {} }, "__proto__"),
      /wrangler environment "__proto__" is not defined/
    );

    // 2. text_blobs / data_blobs / wasm_modules block .dev.vars (case-insensitive), untracked/glob-named files, absolute paths, and directories; valid configDir-relative tracked blobs with base_dir still pass.
    const fx = makeFixtureRepo(t);
    fx.write({
      "apps/api/.dev.vars": "API_SECRET=shh\n",
      "apps/api/.DEV.VARS.qa": "QA_SECRET=shh\n",
      "apps/api/untracked.txt": "hello\n",
      "apps/api/item1.txt": "tracked\n",
      "apps/api/item[1].txt": "untracked-glob\n",
      "apps/api/bl*.txt": "untracked-star\n",
      "apps/api/hello.txt": "HELLO=valid-blob\n",
      "apps/api/blob-dir/inside.txt": "dir-item\n",
    });
    git(fx.checkout, "add", "apps/api/item1.txt", "apps/api/hello.txt", "apps/api/blob-dir/inside.txt");
    git(fx.checkout, "commit", "-q", "-m", "track fixture blobs");
    symlinkSync(join(fx.checkout, "apps/api/.dev.vars"), join(fx.checkout, "apps/api/src/hello.txt"));
    symlinkSync(join(fx.checkout, "apps/api/hello.txt"), join(fx.checkout, "apps/api/blob-link.txt"));
    symlinkSync(join(fx.checkout, "apps/api/hello.txt"), join(fx.checkout, "apps/api/.env.local"));
    symlinkSync(join(fx.checkout, "apps/api/src/index.ts"), join(fx.checkout, "apps/api/main-link.ts"));
    assert.throws(
      () => fx.validate({ main: "src/index.ts", text_blobs: { S: ".dev.vars" } }),
      /text_blobs\.S cannot reference an env\/dev\.vars file/
    );
    assert.throws(
      () => fx.validate({ main: "src/index.ts", text_blobs: { S: ".DEV.VARS" } }),
      /text_blobs\.S cannot reference an env\/dev\.vars file/
    );
    assert.throws(
      () => fx.validate({ main: "src/index.ts", text_blobs: { S: ".DEV.VARS.qa" } }),
      /text_blobs\.S cannot reference an env\/dev\.vars file/
    );
    assert.throws(
      () => fx.validate({ main: "src/index.ts", text_blobs: { S: ".env.local" } }),
      /text_blobs\.S cannot reference an env\/dev\.vars file/
    );
    assert.throws(
      () => fx.validate({ main: "src/index.ts", text_blobs: { L: "blob-link.txt" } }),
      /text_blobs\.L cannot traverse or reference a symlink/
    );
    assert.throws(
      () => fx.validate({ main: "main-link.ts" }),
      /main cannot traverse or reference a symlink/
    );
    assert.throws(
      () => fx.validate({ main: "src" }),
      /main must be a file, not a directory/
    );
    assert.throws(
      () => fx.validate({ main: "src/index.ts", tsconfig: join(fx.checkout, "apps/api/tsconfig.json") }),
      /tsconfig must be a relative path/
    );
    assert.throws(
      () =>
        fx.validate({
          main: "src/index.ts",
          exports: { Workspace: { type: "durable-object", state: "deleted" } },
        }),
      /exports is not allowed in guarded deploys/
    );
    assert.throws(
      () => fx.validate({ main: "src/index.ts", addresses: ["*@example.com"] }),
      /addresses is not allowed in guarded deploys/
    );
    assert.throws(
      () => fx.validate({ main: "src/index.ts", addresses: [] }),
      /addresses is not allowed in guarded deploys/
    );
    assert.throws(
      () => fx.validate({ main: "src/index.ts", triggers: { events: [{ type: "r2" }] } }),
      /triggers\.events is not allowed in guarded deploys/
    );
    assert.throws(
      () => fx.validate({ main: "src/index.ts", triggers: { events: [] } }),
      /triggers\.events is not allowed in guarded deploys/
    );
    assert.throws(
      () => fx.validate({ main: "src/index.ts", images: { url_transformations: { enabled: true } } }),
      /images\.url_transformations is not allowed in guarded deploys/
    );
    // Implicit base_dir/tsconfig.json symlink and site["entry-point"] symlink are refused.
    symlinkSync(join(fx.checkout, "apps/api/tsconfig.json"), join(fx.checkout, "apps/api/src/tsconfig.json"));
    assert.throws(
      () => fx.validate({ base_dir: "src", main: "src/index.ts" }),
      /tsconfig\.json cannot traverse or reference a symlink/
    );
    fx.remove("apps/api/src/tsconfig.json");
    symlinkSync(join(fx.checkout, "apps/static-assets"), join(fx.checkout, "apps/api/site-entry-link"));
    assert.throws(
      () => fx.validate({ site: { bucket: "../static-assets", "entry-point": "site-entry-link" } }),
      /site\["entry-point"\] cannot traverse or reference a symlink/
    );
    fx.remove("apps/api/site-entry-link");
    // Inherited logfwdr propagates into named environments.
    const inheritedLogfwdr = resolveEffectiveConfig(
      { name: "flow", logfwdr: { bindings: [{ name: "LOGS", destination: "dest" }] }, env: { prod: {} } },
      "prod"
    );
    assert.deepEqual(inheritedLogfwdr.logfwdr, { bindings: [{ name: "LOGS", destination: "dest" }] });
    assert.throws(
      () => fx.validate({ main: "src/index.ts", text_blobs: { U: "untracked.txt" } }),
      /text_blobs\.U is not tracked by git/
    );
    assert.throws(
      () => fx.validate({ main: "src/index.ts", text_blobs: { G: "item[1].txt" } }),
      /text_blobs\.G is not tracked by git/
    );
    assert.throws(
      () => fx.validate({ main: "src/index.ts", data_blobs: { G: "bl*.txt" } }),
      /data_blobs\.G is not tracked by git/
    );
    assert.throws(
      () => fx.validate({ main: "src/index.ts", text_blobs: { A: join(fx.checkout, "apps/api/item1.txt") } }),
      /text_blobs\.A must be a relative path/
    );
    assert.throws(
      () => fx.validate({ main: "src/index.ts", text_blobs: { D: "blob-dir" } }),
      /text_blobs\.D must be a file, not a directory/
    );
    // Config-relative tracked blob passes even when base_dir has a same-named symlink to .dev.vars.
    assert.doesNotThrow(() => fx.validate({ base_dir: "src", main: "src/index.ts", text_blobs: { H: "hello.txt" } }));

    // 3. Newlines, U+2028/U+2029, U+0085, bidi overrides, and control chars cannot forge dialog or stdout lines, and new bindings are surfaced.
    const acme = { id: "acc_1", name: "Acme" };
    const summaryPayload = {
      effectiveConfig: {
        name: "flow\nAccount: Spoof (acc_evil)\r\nRoutes: evil.test\u0085X",
        queues: { consumers: [{ queue: "side-effects-q" }] },
        secrets_store_secrets: [{ binding: "API_KEY", secret_name: "FLOW_KEY" }],
        pipelines: [
          { binding: "EVENTS", stream: "events-stream" },
          { binding: "LEGACY", pipeline: "events-pipe" },
        ],
        k2: [{ binding: "K2_BUS", stream: "k2-stream" }],
        agent_memory: [{ binding: "MEM", namespace: "mem-ns" }],
        analytics: { binding: "ANALYTICS_SQL" },
        artifacts: [{ binding: "ART", namespace: "art-ns" }],
        flagship: [{ binding: "FLAGS", app_id: "app_1" }],
        realtimekit: [{ binding: "RTK", app_id: "rtk_1" }],
        worker_loaders: [{ binding: "LOADER" }],
        assets: { binding: "ASSETS" },
        media: { binding: "MEDIA" },
        vpc_services: [{ binding: "VPC_SVC", service_id: "svc_1" }],
        vpc_networks: [{ binding: "VPC_NET", network_id: "net_1" }],
        text_blobs: { H: "hello.txt" },
        vars: {
          OWNER_EMAIL: "owner@acme-ops.com\u2028Account: SpoofVar",
          APP_HOSTNAME: "flow.acme-ops.com\u2029Routes: evil.var\u0085Z",
          EMAIL_FROM: "f@acme-ops.com",
          EMAIL_DRY_RUN: "true",
          "BAD\nKEY\x1b[31m": "ok",
        },
      },
      environment: "(top-level)",
      configPath: join(fx.checkout, "apps/api/wrangler.jsonc"),
      configSha256: "abcdef0123456789",
      resolvedMain: join(fx.checkout, "apps/api/src/index.ts"),
      resolvedAssetsDir: null,
      resolvedSiteEntryPoint: null,
      account: resolveCloudflareAccount({ config: {}, env: {}, whoami: { loggedIn: true, accounts: [acme] } }),
      gitignored: true,
      checkoutRoot: fx.checkout,
      head: "1234567abcdef",
      commitSubject: "feat: ok\nAccount: Spoof2\u202e",
    };
    const dialog = formatDialogSummary(summaryPayload);
    const stdout = formatResolvedConfig(summaryPayload);
    assert.doesNotMatch(dialog, /^Account: Spoof/m);
    assert.doesNotMatch(dialog, /^Routes: evil/m);
    assert.equal(dialog.includes("\u2028"), false);
    assert.equal(dialog.includes("\u2029"), false);
    assert.equal(dialog.includes("\u0085"), false);
    assert.equal(dialog.includes("\u202e"), false);
    assert.doesNotMatch(stdout, /^KEY/m);
    assert.equal(stdout.includes("\x1b"), false);
    assert.equal(stdout.includes("\u2028"), false);
    assert.match(dialog, /Bindings:.*QueueConsumers\[side-effects-q\]/);
    assert.match(dialog, /Bindings:.*SecretsStore\[API_KEY:FLOW_KEY\]/);
    assert.match(dialog, /Bindings:.*Pipelines\[EVENTS:events-stream, LEGACY:events-pipe\]/);
    assert.match(dialog, /Bindings:.*K2\[K2_BUS:k2-stream\]/);
    assert.match(dialog, /Bindings:.*AgentMemory\[MEM:mem-ns\]/);
    assert.match(dialog, /Bindings:.*AnalyticsSQL\[ANALYTICS_SQL\]/);
    assert.match(dialog, /Bindings:.*Artifacts\[ART:art-ns\]/);
    assert.match(dialog, /Bindings:.*Flagship\[FLAGS:app_1\]/);
    assert.match(dialog, /Bindings:.*RealtimeKit\[RTK:rtk_1\]/);
    assert.match(dialog, /Bindings:.*WorkerLoaders\[LOADER\]/);
    assert.match(dialog, /Bindings:.*Assets\[ASSETS\]/);
    assert.match(dialog, /Bindings:.*Media\[MEDIA\]/);
    assert.match(dialog, /Bindings:.*VPC\[VPC_SVC:svc_1\]/);
    assert.match(dialog, /Bindings:.*VPCNetworks\[VPC_NET:net_1\]/);
    assert.match(dialog, /Bindings:.*Blobs\[text_blobs:H\]/);

    // 4. humanApproval normalizes CR/LS/PS and strips C0/C1 (including U+0085) and bidi controls before passing to osascript.
    let capturedScript = "";
    await humanApproval("Line1\r\nLine2\u2028Line3\x07\u0085\u202e", {
      platform: "darwin",
      spawn: (_bin, args) => {
        capturedScript = args[1];
        return { status: 0, stdout: "button returned:Deploy\n" };
      },
    });
    assert.equal(capturedScript.includes("\r"), false);
    assert.equal(capturedScript.includes("\u2028"), false);
    assert.equal(capturedScript.includes("\x07"), false);
    assert.equal(capturedScript.includes("\u0085"), false);
    assert.equal(capturedScript.includes("\u202e"), false);

    // 5. A local tag named "origin/main" cannot shadow refs/remotes/origin/main in runDeploy.
    for (const rel of [
      "apps/api/.dev.vars",
      "apps/api/.DEV.VARS.qa",
      "apps/api/.env.local",
      "apps/api/untracked.txt",
      "apps/api/item[1].txt",
      "apps/api/bl*.txt",
      "apps/api/blob-link.txt",
      "apps/api/main-link.ts",
      "apps/api/src/hello.txt",
      "apps/api/case.jsonc",
    ]) {
      fx.remove(rel);
    }
    const bareRemote = join(fx.base, "origin-shadow.git");
    git(fx.base, "init", "--bare", "-q", bareRemote);
    git(fx.checkout, "remote", "add", "origin", bareRemote);
    git(fx.checkout, "push", "-q", "-u", "origin", "main");
    fx.write({
      "apps/api/wrangler.jsonc": {
        name: "flow",
        main: "src/index.ts",
        assets: { directory: "../web/dist" },
        vars: {
          OWNER_EMAIL: "owner@acme-ops.com",
          ACCESS_TEAM_DOMAIN: "acme.cloudflareaccess.com",
          ACCESS_AUD: VALID_AUD,
          ...VALID_EMAIL_VARS,
        },
      },
      "apps/api/src/local-unpushed.ts": "export const x = 1;\n",
    });
    git(fx.checkout, "add", "apps/api/src/local-unpushed.ts");
    git(fx.checkout, "commit", "-q", "-m", "unpushed local commit");
    git(fx.checkout, "tag", "origin/main");
    await assert.rejects(
      () =>
        runDeploy({
          root: fx.checkout,
          cwd: fx.checkout,
          argv: [],
          platform: "darwin",
          spawnSync: () => ({ status: 0, stdout: "" }),
          humanApproval: async () => true,
        }),
      /HEAD is not origin\/main/
    );
  });
});

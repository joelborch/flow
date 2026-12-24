import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { DEFAULT_ROOT, checkArchitecture } from "./check-architecture.mjs";

/** Write `{ relativePath: content }` to a temp workspace that is removed after test `t`. */
function makeFixture(t, files) {
  const dir = mkdtempSync(join(tmpdir(), "flow-arch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  return dir;
}

/** Assert the check failed and that, for each entry, one violation contains all of its fragments. */
function assertViolations(result, expected) {
  assert.equal(result.ok, false);
  for (const fragments of expected) {
    assert.ok(
      result.violations.some((violation) => fragments.every((fragment) => violation.includes(fragment))),
      `no violation contains ${fragments.join(" + ")}:\n${result.violations.join("\n")}`
    );
  }
}

test("checkArchitecture passes on the repository root", () => {
  const result = checkArchitecture(DEFAULT_ROOT);
  assert.equal(result.ok, true, result.violations.join("\n"));
  assert.equal(result.stats.cycles, 0);
  assert.ok(result.stats.filesChecked > 50);
});

test("detects direct, workspace-package, and .js circular imports with accurate cycle paths", (t) => {
  const result = checkArchitecture(
    makeFixture(t, {
      "packages/shared/package.json": JSON.stringify({ name: "@flow/shared", exports: { ".": "./src/index.ts" } }),
      "packages/core/package.json": JSON.stringify({ name: "@flow/core", exports: { ".": "./src/index.ts" } }),
      "packages/shared/src/index.ts": `import { c } from "@flow/core"; export const s = c;\n`,
      "packages/core/src/index.ts": `import { s } from "@flow/shared"; export const c = s;\n`,
      "scripts/a.js": `import { b } from "./b.js"; import { c } from "./c.js"; export const a = b + c;\n`,
      "scripts/b.js": `import { a } from "./a.js"; export const b = a + 1;\n`,
      "scripts/c.js": `import { a } from "./a.js"; export const c = a + 1;\n`,
    })
  );
  assert.equal(result.stats.cycles, 2);
  assertViolations(result, [["circular import detected", "scripts/a.js -> scripts/b.js -> scripts/a.js"]]);
  assert.ok(!result.violations.some((v) => v.includes("scripts/b.js -> scripts/c.js")), result.violations.join("\n"));
});

test("enforces package DAG by specifier and relative path, plus transitive browser Zod isolation", (t) => {
  const result = checkArchitecture(
    makeFixture(t, {
      "packages/shared/package.json": JSON.stringify({
        name: "@flow/shared",
        exports: { ".": "./src/index.ts", "./primitives": "./src/primitives.ts" },
      }),
      "packages/shared/src/index.ts": `export const ZodBarrel = 1;\n`,
      "packages/shared/src/primitives.ts": `export { ZodBarrel } from "./index.js";\n`,
      "packages/shared/src/bad-rel.ts": `import { x } from "../../core/src/helper.js"; export const y = x;\n`,
      "packages/core/src/helper.ts": `export const x = 1;\n`,
      "apps/web/src/bad-core.ts": `import { z } from "@flow/core"; export const a = z;\n`,
      "apps/web/src/bad-shared.ts": `import { TaskSchema } from "@flow/shared"; export const s = TaskSchema;\n`,
      "apps/web/src/bad-transitive.ts": `import { ZodBarrel } from "@flow/shared/primitives"; export const z = ZodBarrel;\n`,
    })
  );
  assertViolations(result, [
    ["bad-rel.ts", "packages/core/src/helper.ts"],
    ["bad-core.ts", "@flow/core"],
    ["bad-shared.ts", "runtime values"],
    ["bad-transitive.ts", "packages/shared/src/index.ts"],
  ]);
});

test("enforces single SQLite owner including state.storage.sql.exec without flagging property names", (t) => {
  const result = checkArchitecture(
    makeFixture(t, {
      "packages/core/src/ok.ts": `export function q(sql: SqlStorage) { return sql.exec("SELECT 1"); }\n`,
      "apps/api/src/ok-props.ts": `export const meta = { SqlStorage: "doc", run() { return { exec() {} }.exec(); } };\n`,
      "apps/api/src/leak-direct.ts": `export function bad(state: any) { return state.storage.sql.exec("SELECT 1"); }\n`,
      "apps/api/src/leak-type.ts": `export function bad(sql: SqlStorage) { return sql.exec("SELECT 1"); }\n`,
    })
  );
  assertViolations(result, [["leak-direct.ts"], ["leak-type.ts"]]);
  assert.ok(!result.violations.some((v) => v.includes("ok-props.ts")));
});

test("enforces apps/web/src internal layer direction including template-literal dynamic imports", (t) => {
  const result = checkArchitecture(
    makeFixture(t, {
      "apps/web/src/lib/util.ts": "export const u = () => import(`../store/state.js`);\n",
      "apps/web/src/store/state.ts": `import { y } from "../board/Card.js"; export const x = y;\n`,
      "apps/web/src/shell/TopBar.tsx": `import { route } from "../settings/route.js"; export const r = route;\n`,
      "apps/web/src/shell/bad-ui.ts": `import { z } from "../settings/ui.js"; export const s = z;\n`,
      "apps/web/src/board/Card.ts": `export const y = 1;\n`,
      "apps/web/src/settings/route.ts": `export const route = "/settings";\n`,
      "apps/web/src/settings/ui.ts": `export const z = 2;\n`,
    })
  );
  assertViolations(result, [["lib/util.ts"], ["store/state.ts"], ["shell/bad-ui.ts"]]);
  assert.ok(!result.violations.some((v) => v.includes("TopBar.tsx")));
});

test("enforces cyclomatic complexity limit on functions and constructors with tight allowlist ratchet", (t) => {
  const dir = makeFixture(t, {
    "apps/web/src/a.ts": `export class BigThing {
  constructor(n: number) {
    if (n > 1) n++;
    if (n > 2) n++;
    if (n > 3) n++;
  }
}
export function complex(n: number) {
  let acc = 0;
  if (n > 1) acc += 1;
  if (n > 2) acc += 2;
  if (n > 3) acc += 3;
  if (n > 4) acc += 4;
  return acc;
}\n`,
  });
  const constructorKey = "apps/web/src/a.ts:BigThing.constructor";
  const functionKey = "apps/web/src/a.ts:complex";

  assertViolations(checkArchitecture(dir, { ccLimit: 3 }), [["BigThing.constructor", "CC=4"], ["a.ts:complex"]]);

  const capped = checkArchitecture(dir, { ccLimit: 3, ccAllowlist: { [constructorKey]: 4, [functionKey]: 5 } });
  assert.equal(capped.ok, true, capped.violations.join("\n"));

  assertViolations(checkArchitecture(dir, { ccLimit: 3, ccAllowlist: { [constructorKey]: 4, [functionKey]: 8 } }), [
    ["loose CC allowlist entry"],
  ]);
  assertViolations(checkArchitecture(dir, { ccLimit: 10, ccAllowlist: { [functionKey]: 12 } }), [
    ["stale CC allowlist entry"],
  ]);
});

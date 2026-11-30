import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { DEFAULT_ROOT, checkArchitecture } from "./check-architecture.mjs";

function withFixture(files, fn) {
  const dir = mkdtempSync(join(tmpdir(), "flow-arch-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const abs = join(dir, rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content, "utf8");
    }
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("checkArchitecture passes on the repository root", () => {
  const result = checkArchitecture(DEFAULT_ROOT);
  assert.equal(result.ok, true, result.violations.join("\n"));
  assert.equal(result.stats.cycles, 0);
  assert.ok(result.stats.filesChecked > 50);
});

test("detects direct, workspace-package, and .js circular imports with accurate cycle paths", () => {
  withFixture(
    {
      "packages/shared/package.json": JSON.stringify({ name: "@flow/shared", exports: { ".": "./src/index.ts" } }),
      "packages/core/package.json": JSON.stringify({ name: "@flow/core", exports: { ".": "./src/index.ts" } }),
      "packages/shared/src/index.ts": `import { c } from "@flow/core"; export const s = c;\n`,
      "packages/core/src/index.ts": `import { s } from "@flow/shared"; export const c = s;\n`,
      "scripts/a.js": `import { b } from "./b.js"; import { c } from "./c.js"; export const a = b + c;\n`,
      "scripts/b.js": `import { a } from "./a.js"; export const b = a + 1;\n`,
      "scripts/c.js": `import { a } from "./a.js"; export const c = a + 1;\n`,
    },
    (dir) => {
      const result = checkArchitecture(dir);
      assert.equal(result.ok, false);
      assert.equal(result.stats.cycles, 2);
      const cycleMsgs = result.violations.filter((v) => v.includes("circular import detected"));
      assert.ok(
        cycleMsgs.some(
          (v) => v.includes("scripts/a.js -> scripts/b.js -> scripts/a.js") && !v.includes("scripts/b.js -> scripts/c.js")
        ),
        cycleMsgs.join("\n")
      );
    }
  );
});

test("enforces package DAG by specifier and relative path, plus transitive browser Zod isolation", () => {
  withFixture(
    {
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
    },
    (dir) => {
      const result = checkArchitecture(dir);
      assert.equal(result.ok, false);
      assert.ok(result.violations.some((v) => v.includes("bad-rel.ts") && v.includes("packages/core/src/helper.ts")));
      assert.ok(result.violations.some((v) => v.includes("bad-core.ts") && v.includes("@flow/core")));
      assert.ok(result.violations.some((v) => v.includes("bad-shared.ts") && v.includes("runtime values")));
      assert.ok(result.violations.some((v) => v.includes("bad-transitive.ts") && v.includes("packages/shared/src/index.ts")));
    }
  );
});

test("enforces single SQLite owner including state.storage.sql.exec without flagging property names", () => {
  withFixture(
    {
      "packages/core/src/ok.ts": `export function q(sql: SqlStorage) { return sql.exec("SELECT 1"); }\n`,
      "apps/api/src/ok-props.ts": `export const meta = { SqlStorage: "doc", run() { return { exec() {} }.exec(); } };\n`,
      "apps/api/src/leak-direct.ts": `export function bad(state: any) { return state.storage.sql.exec("SELECT 1"); }\n`,
      "apps/api/src/leak-type.ts": `export function bad(sql: SqlStorage) { return sql.exec("SELECT 1"); }\n`,
    },
    (dir) => {
      const result = checkArchitecture(dir);
      assert.equal(result.ok, false);
      assert.ok(!result.violations.some((v) => v.includes("ok-props.ts")));
      assert.ok(result.violations.some((v) => v.includes("leak-direct.ts")));
      assert.ok(result.violations.some((v) => v.includes("leak-type.ts")));
    }
  );
});

test("enforces apps/web/src internal layer direction including template-literal dynamic imports", () => {
  withFixture(
    {
      "apps/web/src/lib/util.ts": "export const u = () => import(`../store/state.js`);\n",
      "apps/web/src/store/state.ts": `import { y } from "../board/Card.js"; export const x = y;\n`,
      "apps/web/src/shell/TopBar.tsx": `import { route } from "../settings/route.js"; export const r = route;\n`,
      "apps/web/src/shell/bad-ui.ts": `import { z } from "../settings/ui.js"; export const s = z;\n`,
      "apps/web/src/board/Card.ts": `export const y = 1;\n`,
      "apps/web/src/settings/route.ts": `export const route = "/settings";\n`,
      "apps/web/src/settings/ui.ts": `export const z = 2;\n`,
    },
    (dir) => {
      const result = checkArchitecture(dir);
      assert.equal(result.ok, false);
      assert.ok(result.violations.some((v) => v.includes("lib/util.ts")));
      assert.ok(result.violations.some((v) => v.includes("store/state.ts")));
      assert.ok(!result.violations.some((v) => v.includes("TopBar.tsx")));
      assert.ok(result.violations.some((v) => v.includes("shell/bad-ui.ts")));
    }
  );
});

test("enforces cyclomatic complexity limit on functions and constructors with tight allowlist ratchet", () => {
  const highCcSource = `export class BigThing {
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
}\n`;

  withFixture({ "apps/web/src/a.ts": highCcSource }, (dir) => {
    const failed = checkArchitecture(dir, { ccLimit: 3 });
    assert.equal(failed.ok, false);
    assert.ok(failed.violations.some((v) => v.includes("BigThing.constructor") && v.includes("CC=4")));
    assert.ok(failed.violations.some((v) => v.includes("a.ts:complex")));

    const capped = checkArchitecture(dir, {
      ccLimit: 3,
      ccAllowlist: {
        "apps/web/src/a.ts:BigThing.constructor": 4,
        "apps/web/src/a.ts:complex": 5,
      },
    });
    assert.equal(capped.ok, true, capped.violations.join("\n"));

    const loose = checkArchitecture(dir, {
      ccLimit: 3,
      ccAllowlist: {
        "apps/web/src/a.ts:BigThing.constructor": 4,
        "apps/web/src/a.ts:complex": 8,
      },
    });
    assert.equal(loose.ok, false);
    assert.ok(loose.violations.some((v) => v.includes("loose CC allowlist entry")));

    const stale = checkArchitecture(dir, {
      ccLimit: 10,
      ccAllowlist: { "apps/web/src/a.ts:complex": 12 },
    });
    assert.equal(stale.ok, false);
    assert.ok(stale.violations.some((v) => v.includes("stale CC allowlist entry")));
  });
});

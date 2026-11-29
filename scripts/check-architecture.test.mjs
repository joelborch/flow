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

test("detects direct and transitive circular imports", () => {
  withFixture(
    {
      "packages/core/src/a.ts": `import { b } from "./b.js"; export const a = b + 1;\n`,
      "packages/core/src/b.ts": `import { a } from "./a.js"; export const b = a + 1;\n`,
    },
    (dir) => {
      const result = checkArchitecture(dir);
      assert.equal(result.ok, false);
      assert.equal(result.stats.cycles, 1);
      assert.ok(result.violations.some((v) => v.includes("circular import")));
    }
  );
});

test("enforces package DAG and blocks runtime bare @flow/shared imports in apps/web", () => {
  withFixture(
    {
      "packages/shared/src/bad.ts": `import { x } from "@flow/core"; export const y = x;\n`,
      "apps/web/src/bad-core.ts": `import { z } from "@flow/core"; export const a = z;\n`,
      "apps/web/src/bad-shared.ts": `import { TaskSchema } from "@flow/shared"; export const s = TaskSchema;\n`,
      "apps/web/src/good-shared.ts": `import type { Task } from "@flow/shared";\nimport { isSnoozed } from "@flow/shared/primitives";\nexport const fn = isSnoozed;\nexport type T = Task;\n`,
    },
    (dir) => {
      const result = checkArchitecture(dir);
      assert.equal(result.ok, false);
      assert.ok(result.violations.some((v) => v.includes("packages/shared/src/bad.ts") && v.includes("@flow/core")));
      assert.ok(result.violations.some((v) => v.includes("apps/web/src/bad-core.ts") && v.includes("@flow/core")));
      assert.ok(result.violations.some((v) => v.includes("apps/web/src/bad-shared.ts") && v.includes("runtime values")));
      assert.ok(!result.violations.some((v) => v.includes("good-shared.ts")));
    }
  );
});

test("enforces single SQLite owner outside packages/core/src", () => {
  withFixture(
    {
      "packages/core/src/ok.ts": `export function q(sql: SqlStorage) { return sql.exec("SELECT 1"); }\n`,
      "apps/api/src/leak.ts": `export function bad(sql: SqlStorage) { return sql.exec("SELECT 1"); }\n`,
    },
    (dir) => {
      const result = checkArchitecture(dir);
      assert.equal(result.ok, false);
      assert.equal(result.violations.length, 2);
      assert.ok(result.violations.every((v) => v.includes("apps/api/src/leak.ts")));
    }
  );
});

test("enforces apps/web/src internal layer direction", () => {
  withFixture(
    {
      "apps/web/src/lib/util.ts": `import { x } from "../store/state.js"; export const u = x;\n`,
      "apps/web/src/store/state.ts": `import { y } from "../board/Card.js"; export const x = y;\n`,
      "apps/web/src/shell/panel.ts": `import { z } from "../settings/ui.js"; export const s = z;\n`,
      "apps/web/src/board/Card.ts": `export const y = 1;\n`,
      "apps/web/src/settings/ui.ts": `export const z = 2;\n`,
    },
    (dir) => {
      const result = checkArchitecture(dir);
      assert.equal(result.ok, false);
      assert.ok(result.violations.some((v) => v.includes("lib/util.ts")));
      assert.ok(result.violations.some((v) => v.includes("store/state.ts")));
      assert.ok(result.violations.some((v) => v.includes("shell/panel.ts")));
    }
  );
});

test("enforces cyclomatic complexity limit and tight allowlist ratchet", () => {
  const highCcSource = `export function complex(n: number) {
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
    assert.ok(failed.violations.some((v) => v.includes("complexity threshold exceeded")));

    const capped = checkArchitecture(dir, {
      ccLimit: 3,
      ccAllowlist: { "apps/web/src/a.ts:complex": 5 },
    });
    assert.equal(capped.ok, true, capped.violations.join("\n"));

    const loose = checkArchitecture(dir, {
      ccLimit: 3,
      ccAllowlist: { "apps/web/src/a.ts:complex": 8 },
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

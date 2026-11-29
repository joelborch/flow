#!/usr/bin/env node
/**
 * Static AST architecture guardrails for Flow.
 *
 * Enforces:
 * 1. Zero circular imports across non-test source files (`packages`, `apps`, `scripts`).
 * 2. Strict workspace package DAG (`shared <- core <- api` and `shared <- web`,
 *    plus type-only or subpath imports from `@flow/shared` in `apps/web`).
 * 3. Single SQLite owner (`sql.exec` / `SqlStorage` allowed only in `packages/core/src`).
 * 4. Strict `apps/web/src` internal layer direction (`lib` bottom, `store` below UI,
 *    `shell` independent of `settings`).
 * 5. Cyclomatic complexity ratchet (`CC <= 25`, with an explicit strict allowlist
 *    that fails if entries go above cap or become stale).
 */
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_CC_LIMIT = 25;
export const DEFAULT_CC_ALLOWLIST = Object.freeze({
  "packages/core/src/automation/match.ts:matchesTrigger": 36,
  "apps/web/src/store/apply.ts:applyOne": 29,
  "apps/web/src/lib/dev-snapshot.ts:devSnapshot": 27,
  "scripts/deploy-guarded.mjs:parseJsonc": 26,
});

const SOURCE_EXTS = new Set([".ts", ".tsx", ".mts", ".mjs"]);
const IGNORE_DIRS = new Set(["node_modules", "dist", "dist-demo", ".git", ".wrangler"]);
const RESOLVE_CANDIDATES = [
  "",
  ".ts",
  ".tsx",
  ".mts",
  ".mjs",
  ".js",
  "/index.ts",
  "/index.tsx",
  "/index.mjs",
  "/index.js",
];

function toPosix(p) {
  return p.split("\\").join("/");
}

function collectDirFiles(dir, rootDir, out) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectDirFiles(full, rootDir, out);
    } else if (
      entry.isFile() &&
      !entry.name.endsWith(".d.ts") &&
      !/\.test\.(ts|tsx|mts|mjs|js)$/.test(entry.name) &&
      SOURCE_EXTS.has(entry.name.slice(entry.name.lastIndexOf(".")))
    ) {
      out.push(toPosix(relative(rootDir, full)));
    }
  }
}

function discoverSourceFiles(rootDir) {
  const out = [];
  for (const top of ["packages", "apps"]) {
    const base = join(rootDir, top);
    if (!existsSync(base)) continue;
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (entry.isDirectory()) collectDirFiles(join(base, entry.name, "src"), rootDir, out);
    }
  }
  collectDirFiles(join(rootDir, "scripts"), rootDir, out);
  return out.sort();
}

function resolveRelativeImport(fromRel, spec, fileSet) {
  const baseDir = posix.dirname(fromRel);
  const raw = posix.normalize(posix.join(baseDir, spec));
  const stripped = raw.replace(/\.(js|jsx|mjs)$/, "");
  const bases = stripped !== raw ? [stripped, raw] : [raw];

  for (const base of bases) {
    for (const suffix of RESOLVE_CANDIDATES) {
      const candidate = `${base}${suffix}`;
      if (fileSet.has(candidate)) return candidate;
    }
  }
  return null;
}

function isTypeOnlyImportDecl(node) {
  const ic = node.importClause;
  if (!ic) return false;
  if (ic.isTypeOnly) return true;
  if (ic.name) return false;
  if (ic.namedBindings && ts.isNamedImports(ic.namedBindings)) {
    return ic.namedBindings.elements.length > 0 && ic.namedBindings.elements.every((el) => el.isTypeOnly);
  }
  return false;
}

function isTypeOnlyExportDecl(node) {
  if (node.isTypeOnly) return true;
  if (node.exportClause && ts.isNamedExports(node.exportClause)) {
    return node.exportClause.elements.length > 0 && node.exportClause.elements.every((el) => el.isTypeOnly);
  }
  return false;
}

function extractModuleRefs(sf) {
  const refs = [];
  function visit(node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      refs.push({ spec: node.moduleSpecifier.text, typeOnly: isTypeOnlyImportDecl(node) });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      refs.push({ spec: node.moduleSpecifier.text, typeOnly: isTypeOnlyExportDecl(node) });
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      refs.push({ spec: node.arguments[0].text, typeOnly: false });
    }
    ts.forEachChild(node, visit);
  }
  ts.forEachChild(sf, visit);
  return refs;
}

const PACKAGE_FORBIDDEN_IMPORTS = [
  { prefix: "packages/shared/src/", banned: ["@flow/core", "@flow/api", "@flow/web"] },
  { prefix: "packages/core/src/", banned: ["@flow/api", "@flow/web"] },
  { prefix: "apps/web/src/", banned: ["@flow/core", "@flow/api"] },
  { prefix: "apps/api/src/", banned: ["@flow/web"] },
];

const WEB_LAYER_RULES = [
  { fromPrefix: "apps/web/src/lib/", bannedDirs: ["store", "shell", "board", "task", "settings"] },
  { fromPrefix: "apps/web/src/store/", bannedDirs: ["shell", "board", "task", "settings"] },
  {
    fromPrefix: "apps/web/src/shell/",
    bannedDirs: ["settings"],
    // The app shell mounts the Settings screen and links to its routes;
    // settings UI internals stay one-way (`settings/* -> shell/*`).
    allowTargets: new Set(["apps/web/src/settings/index.tsx", "apps/web/src/settings/route.ts"]),
  },
];

function checkModuleEdges(relFile, refs, fileSet, violations) {
  const pkgRule = PACKAGE_FORBIDDEN_IMPORTS.find((r) => relFile.startsWith(r.prefix));
  const webLayerRule = WEB_LAYER_RULES.find((r) => relFile.startsWith(r.fromPrefix));
  const resolvedDeps = [];

  for (const ref of refs) {
    if (pkgRule) {
      for (const banned of pkgRule.banned) {
        if (ref.spec === banned || ref.spec.startsWith(`${banned}/`)) {
          violations.push(`package DAG violation: ${relFile} imports ${ref.spec} (${banned} is forbidden)`);
        }
      }
    }
    if (relFile.startsWith("apps/web/src/") && ref.spec === "@flow/shared" && !ref.typeOnly) {
      violations.push(
        `web bundle isolation: ${relFile} imports runtime values from "@flow/shared" (use "import type" or "@flow/shared/primitives")`
      );
    }
    if (!ref.spec.startsWith(".")) continue;
    const target = resolveRelativeImport(relFile, ref.spec, fileSet);
    if (!target) continue;
    resolvedDeps.push(target);

    if (webLayerRule && !webLayerRule.allowTargets?.has(target)) {
      for (const dir of webLayerRule.bannedDirs) {
        if (target.startsWith(`apps/web/src/${dir}/`)) {
          violations.push(`web layer violation: ${relFile} imports ${target}`);
        }
      }
    }
  }
  return resolvedDeps;
}

function findImportCycles(adj) {
  const indexMap = new Map();
  const lowLink = new Map();
  const onStack = new Set();
  const stack = [];
  const cycles = [];
  let nextIndex = 0;

  function strongConnect(node) {
    indexMap.set(node, nextIndex);
    lowLink.set(node, nextIndex);
    nextIndex++;
    stack.push(node);
    onStack.add(node);

    for (const dep of adj.get(node) ?? []) {
      if (!indexMap.has(dep)) {
        strongConnect(dep);
        lowLink.set(node, Math.min(lowLink.get(node), lowLink.get(dep)));
      } else if (onStack.has(dep)) {
        lowLink.set(node, Math.min(lowLink.get(node), indexMap.get(dep)));
      }
    }

    if (lowLink.get(node) === indexMap.get(node)) {
      const component = [];
      let member;
      do {
        member = stack.pop();
        onStack.delete(member);
        component.push(member);
      } while (member !== node);

      if (component.length > 1) {
        cycles.push(component.reverse());
      } else if ((adj.get(node) ?? []).includes(node)) {
        cycles.push([node, node]);
      }
    }
  }

  for (const node of [...adj.keys()].sort()) {
    if (!indexMap.has(node)) strongConnect(node);
  }
  return cycles;
}

function checkDirectSqliteUsage(relFile, sf, violations) {
  if (relFile.startsWith("packages/core/src/")) return;
  let foundExec = false;
  let foundStorage = false;

  function visit(node) {
    if (
      !foundExec &&
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === "sql" &&
      node.expression.name.text === "exec"
    ) {
      foundExec = true;
      violations.push(`SQLite ownership violation: ${relFile} calls sql.exec outside packages/core/src`);
    }
    if (!foundStorage && ts.isIdentifier(node) && node.text === "SqlStorage") {
      foundStorage = true;
      violations.push(`SQLite ownership violation: ${relFile} references SqlStorage outside packages/core/src`);
    }
    ts.forEachChild(node, visit);
  }
  ts.forEachChild(sf, visit);
}

function isFunctionLike(node) {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  );
}

function functionName(node) {
  if (node.name && ts.isIdentifier(node.name)) return node.name.text;
  const p = node.parent;
  if (p && ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return p.name.text;
  if (p && ts.isPropertyAssignment(p) && ts.isIdentifier(p.name)) return p.name.text;
  return "<anonymous>";
}

function computeCyclomaticComplexity(root) {
  let cc = 1;
  function visit(node) {
    if (node !== root && isFunctionLike(node)) return;
    if (
      ts.isIfStatement(node) ||
      ts.isForStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isDoStatement(node) ||
      ts.isCatchClause(node) ||
      ts.isConditionalExpression(node) ||
      ts.isCaseClause(node)
    ) {
      cc++;
    } else if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      if (
        op === ts.SyntaxKind.AmpersandAmpersandToken ||
        op === ts.SyntaxKind.BarBarToken ||
        op === ts.SyntaxKind.QuestionQuestionToken
      ) {
        cc++;
      }
    }
    ts.forEachChild(node, visit);
  }
  ts.forEachChild(root, visit);
  return cc;
}

function collectFunctionComplexities(relFile, sf) {
  const results = [];
  function walk(node) {
    if (isFunctionLike(node)) {
      const name = functionName(node);
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      results.push({ relFile, name, line, cc: computeCyclomaticComplexity(node) });
    }
    ts.forEachChild(node, walk);
  }
  ts.forEachChild(sf, walk);
  return results;
}

function evaluateComplexityRatchet(allFns, ccLimit, allowlist, violations) {
  const seenKeys = new Map();
  let maxCc = 0;

  for (const fn of allFns) {
    if (fn.cc > maxCc) maxCc = fn.cc;
    const key = `${fn.relFile}:${fn.name}`;
    const prevBest = seenKeys.get(key) ?? 0;
    if (fn.cc > prevBest) seenKeys.set(key, fn.cc);

    const allowedCap = allowlist[key];
    if (allowedCap !== undefined) {
      if (fn.cc > allowedCap) {
        violations.push(
          `complexity regression: ${key} (line ${fn.line}) has CC=${fn.cc}, exceeding allowlist cap ${allowedCap}`
        );
      }
    } else if (fn.cc > ccLimit) {
      violations.push(
        `complexity threshold exceeded: ${key} (line ${fn.line}) has CC=${fn.cc} (limit ${ccLimit})`
      );
    }
  }

  for (const [key, cap] of Object.entries(allowlist)) {
    const actual = seenKeys.get(key);
    if (actual === undefined) {
      violations.push(`stale CC allowlist entry: ${key} no longer exists (remove from DEFAULT_CC_ALLOWLIST)`);
    } else if (actual <= ccLimit) {
      violations.push(
        `stale CC allowlist entry: ${key} is now CC=${actual} <= ${ccLimit} (remove from DEFAULT_CC_ALLOWLIST)`
      );
    } else if (actual < cap) {
      violations.push(
        `loose CC allowlist entry: ${key} dropped to CC=${actual} < cap ${cap} (tighten cap)`
      );
    }
  }
  return maxCc;
}

export function checkArchitecture(rootDir = DEFAULT_ROOT, opts = {}) {
  const ccLimit = opts.ccLimit ?? DEFAULT_CC_LIMIT;
  const useDefaultAllowlist = realpathSync(rootDir) === realpathSync(DEFAULT_ROOT);
  const allowlist = opts.ccAllowlist ?? (useDefaultAllowlist ? DEFAULT_CC_ALLOWLIST : {});

  const files = discoverSourceFiles(rootDir);
  const fileSet = new Set(files);
  const adj = new Map();
  const allFns = [];
  const violations = [];

  for (const relFile of files) {
    const absPath = join(rootDir, relFile);
    const src = readFileSync(absPath, "utf8");
    const kind = relFile.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(relFile, src, ts.ScriptTarget.Latest, true, kind);

    const refs = extractModuleRefs(sf);
    adj.set(relFile, checkModuleEdges(relFile, refs, fileSet, violations));
    checkDirectSqliteUsage(relFile, sf, violations);
    allFns.push(...collectFunctionComplexities(relFile, sf));
  }

  const cycles = findImportCycles(adj);
  for (const cycle of cycles) {
    violations.push(`circular import detected: ${cycle.join(" -> ")}`);
  }

  const maxCc = evaluateComplexityRatchet(allFns, ccLimit, allowlist, violations);

  return {
    ok: violations.length === 0,
    violations,
    stats: {
      filesChecked: files.length,
      cycles: cycles.length,
      maxCc,
      allowlistedCount: Object.keys(allowlist).length,
    },
  };
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isEntrypoint) {
  const result = checkArchitecture(DEFAULT_ROOT);
  if (result.ok) {
    console.log(
      `arch:check passed (${result.stats.filesChecked} files, 0 cycles, max CC=${result.stats.maxCc}, ${result.stats.allowlistedCount} allowlisted)`
    );
  } else {
    console.error(`arch:check failed with ${result.violations.length} violation(s):`);
    for (const v of result.violations) console.error(`  - ${v}`);
    process.exit(1);
  }
}

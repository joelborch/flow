#!/usr/bin/env node
/**
 * Static AST architecture guardrails for Flow.
 *
 * Enforces:
 * 1. Zero circular imports across non-test source files (`packages`, `apps`, `scripts`),
 *    resolving both relative paths and workspace `@flow/*` specifiers.
 * 2. Strict workspace package DAG (`shared <- core <- api` and `shared <- web`) checked
 *    against both import specifiers and resolved file ownership, plus transitive Zod /
 *    barrel runtime isolation for `apps/web`.
 * 3. Single SQLite owner (`*.sql.exec` / `sql.exec` and `SqlStorage` allowed only in
 *    `packages/core/src`).
 * 4. Strict `apps/web/src` internal layer direction (`lib` bottom, `store` below UI,
 *    `shell` independent of `settings` internals).
 * 5. Cyclomatic complexity ratchet (`CC <= 25`, including class constructors, with an
 *    explicit strict allowlist that fails if entries exceed cap or become stale).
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

const SOURCE_EXTS = new Set([".ts", ".tsx", ".mts", ".mjs", ".js", ".jsx"]);
const IGNORE_DIRS = new Set(["node_modules", "dist", "dist-demo", ".git", ".wrangler"]);
const RESOLVE_CANDIDATES = [
  "",
  ".ts",
  ".tsx",
  ".mts",
  ".mjs",
  ".js",
  ".jsx",
  "/index.ts",
  "/index.tsx",
  "/index.mjs",
  "/index.js",
  "/index.jsx",
];

function toPosix(p) {
  return p.split("\\").join("/");
}

function scriptKindFor(relFile) {
  if (relFile.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (relFile.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (relFile.endsWith(".js") || relFile.endsWith(".mjs")) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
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
      !/\.test\.(ts|tsx|mts|mjs|js|jsx)$/.test(entry.name) &&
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

function resolveCandidateFile(rawPosix, fileSet) {
  const normalized = posix.normalize(rawPosix);
  const stripped = normalized.replace(/\.(js|jsx|mjs|ts|tsx|mts)$/, "");
  const bases = stripped !== normalized ? [normalized, stripped] : [normalized];
  for (const base of bases) {
    for (const suffix of RESOLVE_CANDIDATES) {
      const candidate = `${base}${suffix}`;
      if (fileSet.has(candidate)) return candidate;
    }
  }
  return null;
}

function resolveExportTarget(target) {
  if (typeof target === "string") return target;
  if (target && typeof target === "object") {
    return target.default ?? target.import ?? target.types ?? null;
  }
  return null;
}

function buildWorkspaceExportMap(rootDir, fileSet) {
  const map = new Map();
  for (const top of ["packages", "apps"]) {
    const base = join(rootDir, top);
    if (!existsSync(base)) continue;
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkgRelDir = `${top}/${entry.name}`;
      const pkgJsonPath = join(rootDir, pkgRelDir, "package.json");
      if (!existsSync(pkgJsonPath)) continue;
      let pkg;
      try {
        pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
      } catch {
        continue;
      }
      if (typeof pkg.name !== "string") continue;

      if (pkg.exports && typeof pkg.exports === "object") {
        for (const [subpath, target] of Object.entries(pkg.exports)) {
          const rawTarget = resolveExportTarget(target);
          if (!rawTarget) continue;
          const spec = subpath === "." ? pkg.name : `${pkg.name}/${subpath.replace(/^\.\//, "")}`;
          const resolved = resolveCandidateFile(posix.join(pkgRelDir, rawTarget), fileSet);
          if (resolved) map.set(spec, resolved);
        }
      }
      if (!map.has(pkg.name)) {
        const fallback = resolveCandidateFile(posix.join(pkgRelDir, pkg.main ?? "src/index.ts"), fileSet);
        if (fallback) map.set(pkg.name, fallback);
      }
    }
  }
  return map;
}

function resolveImportTarget(fromRel, spec, fileSet, workspaceExports) {
  if (spec.startsWith(".")) {
    return resolveCandidateFile(posix.join(posix.dirname(fromRel), spec), fileSet);
  }
  return workspaceExports.get(spec) ?? null;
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

function stringLikeText(node) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
}

function extractModuleRefs(sf) {
  const refs = [];
  function visit(node) {
    if (ts.isImportDeclaration(node)) {
      const spec = stringLikeText(node.moduleSpecifier);
      if (spec !== null) refs.push({ spec, typeOnly: isTypeOnlyImportDecl(node) });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      const spec = stringLikeText(node.moduleSpecifier);
      if (spec !== null) refs.push({ spec, typeOnly: isTypeOnlyExportDecl(node) });
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0
    ) {
      const spec = stringLikeText(node.arguments[0]);
      if (spec !== null) refs.push({ spec, typeOnly: false });
    }
    ts.forEachChild(node, visit);
  }
  ts.forEachChild(sf, visit);
  return refs;
}

const PACKAGE_RULES = [
  { prefix: "packages/shared/src/", bannedPkgs: ["@flow/core", "@flow/api", "@flow/web"], bannedPrefixes: ["packages/core/src/", "apps/api/src/", "apps/web/src/"] },
  { prefix: "packages/core/src/", bannedPkgs: ["@flow/api", "@flow/web"], bannedPrefixes: ["apps/api/src/", "apps/web/src/"] },
  { prefix: "apps/web/src/", bannedPkgs: ["@flow/core", "@flow/api"], bannedPrefixes: ["packages/core/src/", "apps/api/src/"] },
  { prefix: "apps/api/src/", bannedPkgs: ["@flow/web"], bannedPrefixes: ["apps/web/src/"] },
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

function checkModuleEdges(relFile, refs, fileSet, workspaceExports, violations) {
  const pkgRule = PACKAGE_RULES.find((r) => relFile.startsWith(r.prefix));
  const webLayerRule = WEB_LAYER_RULES.find((r) => relFile.startsWith(r.fromPrefix));
  const allDeps = [];
  const runtimeTargets = [];
  const rawRuntimeSpecs = [];

  for (const ref of refs) {
    if (!ref.typeOnly) rawRuntimeSpecs.push(ref.spec);
    if (pkgRule) {
      for (const banned of pkgRule.bannedPkgs) {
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

    const target = resolveImportTarget(relFile, ref.spec, fileSet, workspaceExports);
    if (!target) continue;
    allDeps.push(target);
    if (!ref.typeOnly) runtimeTargets.push(target);

    if (pkgRule) {
      for (const bannedPrefix of pkgRule.bannedPrefixes) {
        if (target.startsWith(bannedPrefix)) {
          violations.push(`package DAG violation: ${relFile} imports ${target}`);
        }
      }
    }
    if (webLayerRule && !webLayerRule.allowTargets?.has(target)) {
      for (const dir of webLayerRule.bannedDirs) {
        if (target.startsWith(`apps/web/src/${dir}/`)) {
          violations.push(`web layer violation: ${relFile} imports ${target}`);
        }
      }
    }
  }
  return { allDeps, runtimeTargets, rawRuntimeSpecs };
}

function checkWebRuntimeIsolation(files, runtimeAdj, rawSpecsByFile, violations) {
  const sharedBarrel = "packages/shared/src/index.ts";
  for (const relFile of files) {
    if (!relFile.startsWith("apps/web/src/")) continue;
    const queue = [{ node: relFile, trail: [relFile] }];
    const visited = new Set([relFile]);

    while (queue.length > 0) {
      const { node, trail } = queue.shift();
      const rawSpecs = rawSpecsByFile.get(node) ?? [];
      if (node !== relFile && rawSpecs.includes("zod")) {
        violations.push(`web bundle isolation: ${relFile} transitively pulls "zod" at runtime via ${trail.join(" -> ")}`);
        break;
      }
      let hitBarrel = false;
      for (const next of runtimeAdj.get(node) ?? []) {
        if (next === sharedBarrel) {
          violations.push(`web bundle isolation: ${relFile} reaches ${sharedBarrel} at runtime via ${[...trail, next].join(" -> ")}`);
          hitBarrel = true;
          break;
        }
        if (!visited.has(next)) {
          visited.add(next);
          queue.push({ node: next, trail: [...trail, next] });
        }
      }
      if (hitBarrel) break;
    }
  }
}

function extractSimpleCycle(component, adj) {
  const scc = new Set(component);
  const start = [...component].sort()[0];
  const path = [start];
  const onPath = new Set([start]);

  function dfs(current) {
    const neighbors = [...(adj.get(current) ?? [])].filter((n) => scc.has(n)).sort();
    for (const next of neighbors) {
      if (next === start) return [...path, start];
      if (!onPath.has(next)) {
        onPath.add(next);
        path.push(next);
        const found = dfs(next);
        if (found) return found;
        path.pop();
        onPath.delete(next);
      }
    }
    return null;
  }

  return dfs(start) ?? component;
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
        cycles.push(extractSimpleCycle(component, adj));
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

function isSqlExecCall(node) {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return false;
  if (node.expression.name.text !== "exec") return false;
  const receiver = node.expression.expression;
  return (
    (ts.isIdentifier(receiver) && receiver.text === "sql") ||
    (ts.isPropertyAccessExpression(receiver) && receiver.name.text === "sql")
  );
}

function isSqlStorageReference(node) {
  if (!ts.isIdentifier(node) || node.text !== "SqlStorage") return false;
  const p = node.parent;
  if (!p) return false;
  if (
    (ts.isPropertyAssignment(p) ||
      ts.isPropertySignature(p) ||
      ts.isMethodDeclaration(p) ||
      ts.isMethodSignature(p) ||
      ts.isPropertyAccessExpression(p)) &&
    p.name === node
  ) {
    return false;
  }
  if (ts.isBindingElement(p) && p.propertyName === node) return false;
  if (ts.isImportSpecifier(p) && p.propertyName === node && p.name !== node) return false;
  return true;
}

function checkDirectSqliteUsage(relFile, sf, violations) {
  if (relFile.startsWith("packages/core/src/")) return;
  let foundExec = false;
  let foundStorage = false;

  function visit(node) {
    if (!foundExec && isSqlExecCall(node)) {
      foundExec = true;
      violations.push(`SQLite ownership violation: ${relFile} calls sql.exec outside packages/core/src`);
    }
    if (!foundStorage && isSqlStorageReference(node)) {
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
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  );
}

function functionName(node) {
  if (ts.isConstructorDeclaration(node)) {
    const cls = node.parent?.name;
    return cls && ts.isIdentifier(cls) ? `${cls.text}.constructor` : "constructor";
  }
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
  const workspaceExports = buildWorkspaceExportMap(rootDir, fileSet);
  const adj = new Map();
  const runtimeAdj = new Map();
  const rawSpecsByFile = new Map();
  const allFns = [];
  const violations = [];

  for (const relFile of files) {
    const src = readFileSync(join(rootDir, relFile), "utf8");
    const sf = ts.createSourceFile(relFile, src, ts.ScriptTarget.Latest, true, scriptKindFor(relFile));

    const refs = extractModuleRefs(sf);
    const { allDeps, runtimeTargets, rawRuntimeSpecs } = checkModuleEdges(
      relFile,
      refs,
      fileSet,
      workspaceExports,
      violations
    );
    adj.set(relFile, allDeps);
    runtimeAdj.set(relFile, runtimeTargets);
    rawSpecsByFile.set(relFile, rawRuntimeSpecs);

    checkDirectSqliteUsage(relFile, sf, violations);
    allFns.push(...collectFunctionComplexities(relFile, sf));
  }

  checkWebRuntimeIsolation(files, runtimeAdj, rawSpecsByFile, violations);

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

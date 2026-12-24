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
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_CC_LIMIT = 25;
/** `"path:function": cap` exemptions from the limit. Empty: every function is within it. */
export const DEFAULT_CC_ALLOWLIST = Object.freeze({});

const SOURCE_EXT = /\.([jt]sx?|m[jt]s)$/;
const EXCLUDED_FILE = /\.d\.ts$|\.test\.[^.]+$/;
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

function collectDirFiles(rootDir, relDir, out) {
  if (!existsSync(join(rootDir, relDir))) return;
  for (const entry of readdirSync(join(rootDir, relDir), { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    const relPath = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      collectDirFiles(rootDir, relPath, out);
    } else if (entry.isFile() && SOURCE_EXT.test(entry.name) && !EXCLUDED_FILE.test(entry.name)) {
      out.push(relPath);
    }
  }
}

/** Root-relative directories of every workspace package, e.g. `packages/core`. */
function workspaceDirs(rootDir) {
  return ["packages", "apps"]
    .filter((top) => existsSync(join(rootDir, top)))
    .flatMap((top) =>
      readdirSync(join(rootDir, top), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => `${top}/${entry.name}`)
    );
}

function resolveCandidateFile(rawPosix, fileSet) {
  const normalized = posix.normalize(rawPosix);
  for (const base of [normalized, normalized.replace(SOURCE_EXT, "")]) {
    for (const suffix of RESOLVE_CANDIDATES) {
      const candidate = `${base}${suffix}`;
      if (fileSet.has(candidate)) return candidate;
    }
  }
  return null;
}

function buildWorkspaceExportMap(rootDir, pkgRelDirs, fileSet) {
  const map = new Map();
  for (const pkgRelDir of pkgRelDirs) {
    let pkg;
    try {
      pkg = JSON.parse(readFileSync(join(rootDir, pkgRelDir, "package.json"), "utf8"));
    } catch {
      continue;
    }
    if (typeof pkg.name !== "string") continue;

    if (pkg.exports && typeof pkg.exports === "object") {
      for (const [subpath, target] of Object.entries(pkg.exports)) {
        const rawTarget = typeof target === "string" ? target : target?.default ?? target?.import ?? target?.types;
        const resolved = rawTarget && resolveCandidateFile(posix.join(pkgRelDir, rawTarget), fileSet);
        if (resolved) map.set(posix.join(pkg.name, subpath), resolved);
      }
    }
    if (!map.has(pkg.name)) {
      const fallback = resolveCandidateFile(posix.join(pkgRelDir, pkg.main ?? "src/index.ts"), fileSet);
      if (fallback) map.set(pkg.name, fallback);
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

/** Visit every descendant of `root` in source order; returning false from `visit` skips that subtree. */
function walk(root, visit) {
  ts.forEachChild(root, (node) => {
    if (visit(node) !== false) walk(node, visit);
  });
}

function isTypeOnlyDecl(node) {
  const clause = ts.isImportDeclaration(node) ? node.importClause : node;
  if (!clause) return false;
  if (clause.isTypeOnly) return true;
  // A default import binds a runtime value, and so may an empty `{}` list.
  const elements = clause.name ? [] : (clause.namedBindings ?? clause.exportClause)?.elements ?? [];
  return elements.length > 0 && elements.every((el) => el.isTypeOnly);
}

function extractModuleRefs(sf) {
  const refs = [];
  walk(sf, (node) => {
    const isStatic = ts.isImportDeclaration(node) || ts.isExportDeclaration(node);
    const isDynamic = ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword;
    const specifier = isStatic ? node.moduleSpecifier : isDynamic ? node.arguments[0] : null;
    if (specifier && ts.isStringLiteralLike(specifier)) {
      refs.push({ spec: specifier.text, typeOnly: isStatic && isTypeOnlyDecl(node) });
    }
  });
  return refs;
}

const PACKAGE_SRC = {
  "@flow/shared": "packages/shared/src/",
  "@flow/core": "packages/core/src/",
  "@flow/api": "apps/api/src/",
  "@flow/web": "apps/web/src/",
};
const BANNED_PACKAGES = {
  "@flow/shared": ["@flow/core", "@flow/api", "@flow/web"],
  "@flow/core": ["@flow/api", "@flow/web"],
  "@flow/web": ["@flow/core", "@flow/api"],
  "@flow/api": ["@flow/web"],
};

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
  const ownPkg = Object.keys(PACKAGE_SRC).find((pkg) => relFile.startsWith(PACKAGE_SRC[pkg]));
  const bannedPkgs = BANNED_PACKAGES[ownPkg] ?? [];
  const webLayerRule = WEB_LAYER_RULES.find((r) => relFile.startsWith(r.fromPrefix));
  const allDeps = [];
  const runtimeTargets = [];
  const rawRuntimeSpecs = [];

  for (const ref of refs) {
    if (!ref.typeOnly) rawRuntimeSpecs.push(ref.spec);
    for (const banned of bannedPkgs) {
      if (ref.spec === banned || ref.spec.startsWith(`${banned}/`)) {
        violations.push(`package DAG violation: ${relFile} imports ${ref.spec} (${banned} is forbidden)`);
      }
    }
    if (ownPkg === "@flow/web" && ref.spec === "@flow/shared" && !ref.typeOnly) {
      violations.push(
        `web bundle isolation: ${relFile} imports runtime values from "@flow/shared" (use "import type" or "@flow/shared/primitives")`
      );
    }

    const target = resolveImportTarget(relFile, ref.spec, fileSet, workspaceExports);
    if (!target) continue;
    allDeps.push(target);
    if (!ref.typeOnly) runtimeTargets.push(target);

    if (bannedPkgs.some((banned) => target.startsWith(PACKAGE_SRC[banned]))) {
      violations.push(`package DAG violation: ${relFile} imports ${target}`);
    }
    if (
      webLayerRule?.bannedDirs.some((dir) => target.startsWith(`apps/web/src/${dir}/`)) &&
      !webLayerRule.allowTargets?.has(target)
    ) {
      violations.push(`web layer violation: ${relFile} imports ${target}`);
    }
  }
  return { allDeps, runtimeTargets, rawRuntimeSpecs };
}

/** Breadth-first search for the shortest runtime import path from a web file to Zod or the shared barrel. */
function findWebRuntimeLeak(relFile, modules) {
  const sharedBarrel = "packages/shared/src/index.ts";
  const queue = [[relFile]];
  const visited = new Set([relFile]);
  for (const trail of queue) {
    const node = trail.at(-1);
    const { runtimeTargets, rawRuntimeSpecs } = modules.get(node);
    if (node !== relFile && rawRuntimeSpecs.includes("zod")) {
      return `transitively pulls "zod" at runtime via ${trail.join(" -> ")}`;
    }
    for (const next of runtimeTargets) {
      if (next === sharedBarrel) {
        return `reaches ${sharedBarrel} at runtime via ${[...trail, next].join(" -> ")}`;
      }
      if (!visited.has(next)) {
        visited.add(next);
        queue.push([...trail, next]);
      }
    }
  }
  return null;
}

/** Depth-first search for one simple cycle through the alphabetically first file of a strongly connected component. */
function extractSimpleCycle(component, modules) {
  const start = [...component].sort()[0];
  function extend(path) {
    const neighbors = modules.get(path.at(-1)).allDeps.filter((dep) => component.includes(dep));
    for (const next of neighbors.sort()) {
      if (next === start) return [...path, start];
      const found = path.includes(next) ? null : extend([...path, next]);
      if (found) return found;
    }
    return null;
  }
  return extend([start]);
}

/** Tarjan's strongly connected components, reporting one readable cycle per component. */
function findImportCycles(modules) {
  const indexMap = new Map();
  const stack = [];
  const cycles = [];

  function strongConnect(node) {
    const { allDeps } = modules.get(node);
    const index = indexMap.size;
    let lowLink = index;
    indexMap.set(node, index);
    stack.push(node);

    for (const dep of allDeps) {
      if (!indexMap.has(dep)) {
        lowLink = Math.min(lowLink, strongConnect(dep));
      } else if (stack.includes(dep)) {
        lowLink = Math.min(lowLink, indexMap.get(dep));
      }
    }

    if (lowLink === index) {
      const component = stack.splice(stack.indexOf(node));
      if (component.length > 1 || allDeps.includes(node)) {
        cycles.push(extractSimpleCycle(component, modules));
      }
    }
    return lowLink;
  }

  for (const node of modules.keys()) {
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
  const isMemberName =
    (ts.isPropertyAssignment(p) ||
      ts.isPropertySignature(p) ||
      ts.isMethodDeclaration(p) ||
      ts.isMethodSignature(p) ||
      ts.isPropertyAccessExpression(p)) &&
    p.name === node;
  const isRenamedFrom = (ts.isBindingElement(p) || ts.isImportSpecifier(p)) && p.propertyName === node;
  return !isMemberName && !isRenamedFrom;
}

function checkDirectSqliteUsage(relFile, sf, violations) {
  if (relFile.startsWith("packages/core/src/")) return;
  const usages = new Set();
  walk(sf, (node) => {
    if (isSqlExecCall(node)) usages.add("calls sql.exec");
    if (isSqlStorageReference(node)) usages.add("references SqlStorage");
  });
  for (const usage of usages) {
    violations.push(`SQLite ownership violation: ${relFile} ${usage} outside packages/core/src`);
  }
}

const FUNCTION_KINDS = new Set([
  ts.SyntaxKind.FunctionDeclaration,
  ts.SyntaxKind.FunctionExpression,
  ts.SyntaxKind.ArrowFunction,
  ts.SyntaxKind.MethodDeclaration,
  ts.SyntaxKind.Constructor,
  ts.SyntaxKind.GetAccessor,
  ts.SyntaxKind.SetAccessor,
]);

// Logical operators are counted through their token, a child of the binary expression.
const BRANCH_KINDS = new Set([
  ts.SyntaxKind.IfStatement,
  ts.SyntaxKind.ForStatement,
  ts.SyntaxKind.ForInStatement,
  ts.SyntaxKind.ForOfStatement,
  ts.SyntaxKind.WhileStatement,
  ts.SyntaxKind.DoStatement,
  ts.SyntaxKind.CatchClause,
  ts.SyntaxKind.ConditionalExpression,
  ts.SyntaxKind.CaseClause,
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
]);

function functionName(node) {
  const p = node.parent;
  if (ts.isConstructorDeclaration(node)) return p.name ? `${p.name.text}.constructor` : "constructor";
  if (node.name && ts.isIdentifier(node.name)) return node.name.text;
  if ((ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p)) && ts.isIdentifier(p.name)) return p.name.text;
  return "<anonymous>";
}

function computeCyclomaticComplexity(root) {
  let cc = 1;
  walk(root, (node) => {
    if (FUNCTION_KINDS.has(node.kind)) return false;
    if (BRANCH_KINDS.has(node.kind)) cc++;
  });
  return cc;
}

function collectFunctionComplexities(relFile, sf) {
  const results = [];
  walk(sf, (node) => {
    if (FUNCTION_KINDS.has(node.kind)) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      results.push({ key: `${relFile}:${functionName(node)}`, line, cc: computeCyclomaticComplexity(node) });
    }
  });
  return results;
}

function evaluateComplexityRatchet(allFns, ccLimit, allowlist, violations) {
  const worstByKey = new Map();
  for (const { key, line, cc } of allFns) {
    worstByKey.set(key, Math.max(worstByKey.get(key) ?? 0, cc));
    const allowedCap = allowlist[key];
    if (allowedCap !== undefined) {
      if (cc > allowedCap) {
        violations.push(
          `complexity regression: ${key} (line ${line}) has CC=${cc}, exceeding allowlist cap ${allowedCap}`
        );
      }
    } else if (cc > ccLimit) {
      violations.push(
        `complexity threshold exceeded: ${key} (line ${line}) has CC=${cc} (limit ${ccLimit})`
      );
    }
  }

  for (const [key, cap] of Object.entries(allowlist)) {
    const actual = worstByKey.get(key);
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
  return Math.max(0, ...worstByKey.values());
}

export function checkArchitecture(rootDir = DEFAULT_ROOT, opts = {}) {
  const ccLimit = opts.ccLimit ?? DEFAULT_CC_LIMIT;
  const useDefaultAllowlist = realpathSync(rootDir) === realpathSync(DEFAULT_ROOT);
  const allowlist = opts.ccAllowlist ?? (useDefaultAllowlist ? DEFAULT_CC_ALLOWLIST : {});

  const pkgRelDirs = workspaceDirs(rootDir);
  const files = [];
  for (const relDir of [...pkgRelDirs.map((dir) => `${dir}/src`), "scripts"]) {
    collectDirFiles(rootDir, relDir, files);
  }
  files.sort();
  const fileSet = new Set(files);
  const workspaceExports = buildWorkspaceExportMap(rootDir, pkgRelDirs, fileSet);
  const modules = new Map();
  const allFns = [];
  const violations = [];

  for (const relFile of files) {
    const src = readFileSync(join(rootDir, relFile), "utf8");
    const sf = ts.createSourceFile(relFile, src, ts.ScriptTarget.Latest, true);
    modules.set(relFile, checkModuleEdges(relFile, extractModuleRefs(sf), fileSet, workspaceExports, violations));
    checkDirectSqliteUsage(relFile, sf, violations);
    allFns.push(...collectFunctionComplexities(relFile, sf));
  }

  for (const relFile of files.filter((file) => file.startsWith(PACKAGE_SRC["@flow/web"]))) {
    const leak = findWebRuntimeLeak(relFile, modules);
    if (leak) violations.push(`web bundle isolation: ${relFile} ${leak}`);
  }

  const cycles = findImportCycles(modules);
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

const entryPath = process.argv[1] ?? "";
if (existsSync(entryPath) && realpathSync(entryPath) === realpathSync(fileURLToPath(import.meta.url))) {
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

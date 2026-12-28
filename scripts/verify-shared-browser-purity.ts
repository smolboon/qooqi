import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as vm from "node:vm";
import type ts from "typescript";

type TypeScriptModule = typeof ts;
let cachedTs: TypeScriptModule | undefined;

function loadTypeScript(): TypeScriptModule {
  cachedTs ??= createRequire(import.meta.url)("typescript") as TypeScriptModule;
  return cachedTs;
}

const FORBIDDEN_NODE_GLOBALS = new Set(["process", "Buffer", "require", "global"]);
const SHARED_IMPORT_PREFIX = "@qooqi/shared/";
const TEST_FILE_PATTERN = /\.(?:test|spec|browser)(?:-d)?\.(?:ts|tsx|mts|cts)$/i;

export interface BrowserPurityViolation {
  readonly file: string;
  readonly kind:
    | "missing-export"
    | "node-builtin-import"
    | "unguarded-node-global"
    | "vm-eval-error";
  readonly detail: string;
  readonly line?: number;
}

export interface BrowserPurityReport {
  readonly ok: boolean;
  readonly checkedSubpaths: readonly string[];
  readonly checkedFiles: readonly string[];
  readonly vmEvaluatedFiles: readonly string[];
  readonly violations: readonly BrowserPurityViolation[];
}

function scriptKindFor(filePath: string, tsModule: TypeScriptModule): ts.ScriptKind {
  return filePath.endsWith(".tsx") ? tsModule.ScriptKind.TSX : tsModule.ScriptKind.TS;
}

function collectRuntimeImportSpecifiers(
  source: string,
  filePath: string,
): { readonly valueSpecifiers: string[]; readonly sourceFile: ts.SourceFile } {
  const tsModule = loadTypeScript();
  const sourceFile = tsModule.createSourceFile(
    filePath,
    source,
    tsModule.ScriptTarget.Latest,
    true,
    scriptKindFor(filePath, tsModule),
  );
  const valueSpecifiers: string[] = [];

  const visit = (node: ts.Node): void => {
    if (tsModule.isImportDeclaration(node) && tsModule.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      if (!clause) {
        valueSpecifiers.push(node.moduleSpecifier.text);
        return;
      }
      if (clause.isTypeOnly) return;
      if (
        !clause.name &&
        clause.namedBindings &&
        tsModule.isNamedImports(clause.namedBindings) &&
        clause.namedBindings.elements.length > 0 &&
        clause.namedBindings.elements.every((el) => el.isTypeOnly)
      ) {
        return;
      }
      valueSpecifiers.push(node.moduleSpecifier.text);
      return;
    }

    if (
      tsModule.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      tsModule.isStringLiteral(node.moduleSpecifier)
    ) {
      if (node.isTypeOnly) return;
      if (
        node.exportClause &&
        tsModule.isNamedExports(node.exportClause) &&
        node.exportClause.elements.length > 0 &&
        node.exportClause.elements.every((el) => el.isTypeOnly)
      ) {
        return;
      }
      valueSpecifiers.push(node.moduleSpecifier.text);
      return;
    }

    if (tsModule.isCallExpression(node)) {
      const isDynamicImport = node.expression.kind === tsModule.SyntaxKind.ImportKeyword;
      const isRequire =
        tsModule.isIdentifier(node.expression) && node.expression.text === "require";
      if ((isDynamicImport || isRequire) && node.arguments[0]) {
        const arg = node.arguments[0];
        if (tsModule.isStringLiteralLike(arg)) {
          valueSpecifiers.push(arg.text);
        }
      }
    }

    tsModule.forEachChild(node, visit);
  };

  visit(sourceFile);
  return { valueSpecifiers, sourceFile };
}

function isTypeOfGuardFor(
  expr: ts.Expression,
  globalName: string,
  tsModule: TypeScriptModule,
): boolean {
  if (tsModule.isParenthesizedExpression(expr)) {
    return isTypeOfGuardFor(expr.expression, globalName, tsModule);
  }
  if (tsModule.isBinaryExpression(expr)) {
    const op = expr.operatorToken.kind;
    if (
      op === tsModule.SyntaxKind.ExclamationEqualsEqualsToken ||
      op === tsModule.SyntaxKind.ExclamationEqualsToken ||
      op === tsModule.SyntaxKind.EqualsEqualsEqualsToken ||
      op === tsModule.SyntaxKind.EqualsEqualsToken
    ) {
      const isTypeof = (side: ts.Expression): boolean =>
        tsModule.isTypeOfExpression(side) &&
        tsModule.isIdentifier(side.expression) &&
        side.expression.text === globalName;
      const isUndefinedLiteral = (side: ts.Expression): boolean =>
        tsModule.isStringLiteral(side) && side.text === "undefined";
      return (
        (isTypeof(expr.left) && isUndefinedLiteral(expr.right)) ||
        (isTypeof(expr.right) && isUndefinedLiteral(expr.left))
      );
    }
    if (op === tsModule.SyntaxKind.AmpersandAmpersandToken) {
      return (
        isTypeOfGuardFor(expr.left, globalName, tsModule) ||
        isTypeOfGuardFor(expr.right, globalName, tsModule)
      );
    }
    if (op === tsModule.SyntaxKind.BarBarToken) {
      return (
        isTypeOfGuardFor(expr.left, globalName, tsModule) ||
        isTypeOfGuardFor(expr.right, globalName, tsModule)
      );
    }
  }
  return false;
}

function isGuardedByTypeOf(
  identifier: ts.Identifier,
  globalName: string,
  tsModule: TypeScriptModule,
): boolean {
  let current: ts.Node | undefined = identifier;
  while (current?.parent) {
    const parent: ts.Node = current.parent;
    if (tsModule.isTypeOfExpression(parent) && parent.expression === current) {
      return true;
    }
    if (
      tsModule.isBinaryExpression(parent) &&
      parent.right === current &&
      (parent.operatorToken.kind === tsModule.SyntaxKind.AmpersandAmpersandToken ||
        parent.operatorToken.kind === tsModule.SyntaxKind.BarBarToken) &&
      isTypeOfGuardFor(parent.left, globalName, tsModule)
    ) {
      return true;
    }
    if (
      tsModule.isConditionalExpression(parent) &&
      (parent.whenTrue === current || parent.whenFalse === current) &&
      isTypeOfGuardFor(parent.condition, globalName, tsModule)
    ) {
      return true;
    }
    if (
      tsModule.isIfStatement(parent) &&
      (parent.thenStatement === current || parent.elseStatement === current) &&
      isTypeOfGuardFor(parent.expression, globalName, tsModule)
    ) {
      return true;
    }
    current = parent;
  }
  return false;
}

function isNonValueIdentifier(node: ts.Identifier, tsModule: TypeScriptModule): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (tsModule.isPropertyAccessExpression(parent) && parent.name === node) return true;
  if (tsModule.isPropertyAssignment(parent) && parent.name === node) return true;
  if (tsModule.isPropertyDeclaration(parent) && parent.name === node) return true;
  if (tsModule.isPropertySignature(parent) && parent.name === node) return true;
  if (tsModule.isMethodDeclaration(parent) && parent.name === node) return true;
  if (tsModule.isMethodSignature(parent) && parent.name === node) return true;
  if (tsModule.isGetAccessorDeclaration(parent) && parent.name === node) return true;
  if (tsModule.isSetAccessorDeclaration(parent) && parent.name === node) return true;
  if (tsModule.isBindingElement(parent) && parent.propertyName === node) return true;
  if (tsModule.isImportSpecifier(parent) || tsModule.isExportSpecifier(parent)) return true;
  if (tsModule.isQualifiedName(parent)) return true;
  if (tsModule.isLabeledStatement(parent) || tsModule.isBreakOrContinueStatement(parent)) {
    return true;
  }
  if (tsModule.isParameter(parent) && parent.name === node) return true;
  if (tsModule.isVariableDeclaration(parent) && parent.name === node) return true;
  if (tsModule.isFunctionDeclaration(parent) && parent.name === node) return true;
  if (tsModule.isClassDeclaration(parent) && parent.name === node) return true;
  if (tsModule.isEnumDeclaration(parent) && parent.name === node) return true;
  if (tsModule.isEnumMember(parent) && parent.name === node) return true;
  return false;
}

function collectPatternBindingNames(
  name: ts.BindingName,
  target: Set<string>,
  tsModule: TypeScriptModule,
): void {
  if (tsModule.isIdentifier(name)) {
    target.add(name.text);
    return;
  }
  for (const element of name.elements) {
    if (tsModule.isOmittedExpression(element)) continue;
    collectPatternBindingNames(element.name, target, tsModule);
  }
}

export function analyzeBrowserPuritySource(
  source: string,
  fileLabel: string,
): {
  readonly valueSpecifiers: readonly string[];
  readonly violations: readonly BrowserPurityViolation[];
} {
  const tsModule = loadTypeScript();
  const { valueSpecifiers, sourceFile } = collectRuntimeImportSpecifiers(source, fileLabel);
  const violations: BrowserPurityViolation[] = [];

  for (const specifier of valueSpecifiers) {
    if (specifier.startsWith("node:") || isBuiltin(specifier)) {
      violations.push({
        file: fileLabel,
        kind: "node-builtin-import",
        detail: `Browser-reachable shared module imports Node builtin "${specifier}".`,
      });
    }
  }

  const visit = (node: ts.Node, shadowed: ReadonlySet<string>): void => {
    if (
      tsModule.isTypeNode(node) ||
      tsModule.isInterfaceDeclaration(node) ||
      tsModule.isTypeAliasDeclaration(node) ||
      tsModule.isImportDeclaration(node) ||
      tsModule.isExportDeclaration(node)
    ) {
      return;
    }

    let nextShadowed = shadowed;
    if (tsModule.isBlock(node) || tsModule.isSourceFile(node)) {
      const local = new Set(shadowed);
      for (const stmt of node.statements) {
        if (tsModule.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            collectPatternBindingNames(decl.name, local, tsModule);
          }
        } else if (tsModule.isFunctionDeclaration(stmt) && stmt.name) {
          local.add(stmt.name.text);
        } else if (tsModule.isClassDeclaration(stmt) && stmt.name) {
          local.add(stmt.name.text);
        }
      }
      nextShadowed = local;
    } else if (
      tsModule.isFunctionLike(node) &&
      (tsModule.isFunctionDeclaration(node) ||
        tsModule.isFunctionExpression(node) ||
        tsModule.isArrowFunction(node) ||
        tsModule.isMethodDeclaration(node))
    ) {
      const local = new Set(shadowed);
      for (const param of node.parameters) {
        collectPatternBindingNames(param.name, local, tsModule);
      }
      nextShadowed = local;
    } else if (tsModule.isCatchClause(node) && node.variableDeclaration) {
      const local = new Set(shadowed);
      collectPatternBindingNames(node.variableDeclaration.name, local, tsModule);
      nextShadowed = local;
    }

    if (
      tsModule.isIdentifier(node) &&
      FORBIDDEN_NODE_GLOBALS.has(node.text) &&
      !nextShadowed.has(node.text) &&
      !isNonValueIdentifier(node, tsModule) &&
      !isGuardedByTypeOf(node, node.text, tsModule)
    ) {
      const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
      violations.push({
        file: fileLabel,
        kind: "unguarded-node-global",
        line,
        detail: `Unguarded Node global "${node.text}" at line ${line}; guard with typeof ${node.text} !== "undefined" or use Web APIs.`,
      });
    }

    tsModule.forEachChild(node, (child) => visit(child, nextShadowed));
  };

  visit(sourceFile, new Set());
  return { valueSpecifiers, violations };
}

export function evaluatePureModuleInBrowserVm(
  source: string,
  fileLabel: string,
): BrowserPurityViolation | null {
  const tsModule = loadTypeScript();
  const transpiled = tsModule.transpileModule(source, {
    fileName: fileLabel,
    compilerOptions: {
      module: tsModule.ModuleKind.CommonJS,
      target: tsModule.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });

  const moduleObj: { exports: Record<string, unknown> } = { exports: {} };
  const sandbox: Record<string, unknown> = {
    exports: moduleObj.exports,
    module: moduleObj,
    process: undefined,
    Buffer: undefined,
    require: undefined,
    global: undefined,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    atob,
    btoa,
    Uint8Array,
    Int32Array,
    ArrayBuffer,
    DataView,
    Intl,
    crypto: globalThis.crypto,
    performance,
    console: {
      log: () => undefined,
      warn: () => undefined,
      error: () => undefined,
      info: () => undefined,
      debug: () => undefined,
    },
    setTimeout,
    clearTimeout,
  };
  const context = vm.createContext(sandbox);
  try {
    new vm.Script(transpiled.outputText, { filename: fileLabel }).runInContext(context, {
      timeout: 2_000,
    });
    return null;
  } catch (error) {
    return {
      file: fileLabel,
      kind: "vm-eval-error",
      detail: `Evaluating "${fileLabel}" in browser-like VM threw: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export function collectWebImportedSharedSubpaths(webSrcDir: string): string[] {
  const subpaths = new Set<string>();

  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
        walk(fullPath);
        continue;
      }
      if (!entry.isFile() || !/\.(?:ts|tsx|mts|cts)$/.test(entry.name)) continue;
      if (TEST_FILE_PATTERN.test(entry.name) || entry.name.endsWith(".d.ts")) continue;
      const source = readFileSync(fullPath, "utf8");
      if (!source.includes(SHARED_IMPORT_PREFIX)) continue;
      const { valueSpecifiers } = collectRuntimeImportSpecifiers(source, fullPath);
      for (const specifier of valueSpecifiers) {
        if (specifier.startsWith(SHARED_IMPORT_PREFIX)) {
          subpaths.add(specifier);
        }
      }
    }
  };

  if (existsSync(webSrcDir)) walk(webSrcDir);
  return [...subpaths].toSorted();
}

function resolveLocalModulePath(fromFile: string, specifier: string): string | null {
  const base = resolve(dirname(fromFile), specifier);
  for (const candidate of [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mts`,
    join(base, "index.ts"),
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function verifySharedBrowserPurity(rootDir: string): BrowserPurityReport {
  const webSrcDir = resolve(rootDir, "apps/web/src");
  const sharedDir = resolve(rootDir, "packages/shared");
  const sharedPkg = JSON.parse(readFileSync(join(sharedDir, "package.json"), "utf8")) as {
    readonly exports?: Record<string, string | { readonly import?: string }>;
  };

  const checkedSubpaths = collectWebImportedSharedSubpaths(webSrcDir);
  const violations: BrowserPurityViolation[] = [];
  const queue: string[] = [];
  const visited = new Set<string>();
  const vmEvaluatedFiles: string[] = [];

  for (const subpath of checkedSubpaths) {
    const exportKey = `.${subpath.slice("@qooqi/shared".length)}`;
    const exportEntry = sharedPkg.exports?.[exportKey];
    const relativeTarget = typeof exportEntry === "string" ? exportEntry : exportEntry?.import;
    if (!relativeTarget) {
      violations.push({
        file: "packages/shared/package.json",
        kind: "missing-export",
        detail: `Web imports "${subpath}" but packages/shared/package.json has no export "${exportKey}".`,
      });
      continue;
    }
    const targetPath = resolve(sharedDir, relativeTarget);
    if (!existsSync(targetPath)) {
      violations.push({
        file: relative(rootDir, targetPath),
        kind: "missing-export",
        detail: `Export "${exportKey}" resolves to missing file "${relative(rootDir, targetPath)}".`,
      });
      continue;
    }
    queue.push(targetPath);
  }

  while (queue.length > 0) {
    const filePath = queue.pop()!;
    if (visited.has(filePath)) continue;
    visited.add(filePath);

    if (filePath.endsWith(".json")) continue;

    const relPath = relative(rootDir, filePath).replaceAll("\\", "/");
    const source = readFileSync(filePath, "utf8");
    const { valueSpecifiers, violations: fileViolations } = analyzeBrowserPuritySource(
      source,
      relPath,
    );
    violations.push(...fileViolations);

    for (const specifier of valueSpecifiers) {
      if (specifier.startsWith("./") || specifier.startsWith("../")) {
        const nextPath = resolveLocalModulePath(filePath, specifier);
        if (nextPath && !visited.has(nextPath)) {
          queue.push(nextPath);
        }
      }
    }

    if (valueSpecifiers.length === 0 && fileViolations.length === 0) {
      vmEvaluatedFiles.push(relPath);
      const vmError = evaluatePureModuleInBrowserVm(source, relPath);
      if (vmError) violations.push(vmError);
    }
  }

  return {
    ok: violations.length === 0,
    checkedSubpaths,
    checkedFiles: [...visited]
      .map((filePath) => relative(rootDir, filePath).replaceAll("\\", "/"))
      .toSorted(),
    vmEvaluatedFiles: vmEvaluatedFiles.toSorted(),
    violations,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const startedAt = performance.now();
  const report = verifySharedBrowserPurity(rootDir);
  const elapsedMs = performance.now() - startedAt;

  if (!report.ok) {
    console.error(
      `Shared browser-purity check FAILED (${report.violations.length} violation(s) across ${report.checkedFiles.length} files in ${elapsedMs.toFixed(0)}ms):`,
    );
    for (const violation of report.violations) {
      console.error(`  - [${violation.kind}] ${violation.file}: ${violation.detail}`);
    }
    process.exit(1);
  }

  console.log(
    `Shared browser-purity check passed: ${report.checkedSubpaths.length} subpaths, ${report.checkedFiles.length} reachable files (${report.vmEvaluatedFiles.length} VM-evaluated) in ${elapsedMs.toFixed(0)}ms.`,
  );
}

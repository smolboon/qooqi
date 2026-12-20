import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";
import { isPathInside } from "@qooqi/shared/pathContainment";
import type {
  EditorIntelligenceInput,
  EditorIntelligenceResult,
  EditorDiagnostic,
  EditorFileEdits,
  EditorLocation,
} from "@qooqi/contracts";

const MAX_PROJECT_FILES = 10_000;
const MAX_RESULT_ITEMS = 2_000;
const JS_FILE_RE = /\.[cm]?jsx?$/i;
const SCRIPT_FILE_RE = /\.[cm]?[jt]sx?$/i;
const WORD_SUFFIX_RE = /[$\p{ID_Continue}]*$/u;
const VALID_IDENTIFIER_RE = /^[$\p{ID_Start}][$\p{ID_Continue}]*$/u;
const WORD_SUFFIX_INITIAL_WINDOW = 256;

const moduleRequire = createRequire(import.meta.url);
const INSTALLED_LIBRARY_ROOT = path.dirname(moduleRequire.resolve("typescript/lib/lib.d.ts"));

/** Extracts the identifier suffix ending at `offset` in O(wordLength) instead of scanning from 0. */
function identifierSuffixBefore(contents: string, offset: number): string {
  if (offset <= 0) return "";
  let windowSize = WORD_SUFFIX_INITIAL_WINDOW;
  for (;;) {
    const start = Math.max(0, offset - windowSize);
    const slice = contents.slice(start, offset);
    const match = WORD_SUFFIX_RE.exec(slice)?.[0] ?? "";
    if (start === 0 || match.length < slice.length) return match;
    windowSize *= 2;
  }
}

const display = (parts: readonly ts.SymbolDisplayPart[] | undefined) =>
  ts.displayPartsToString(parts ? [...parts] : undefined);

/** Runs only in the compiler worker. No tsserver plugins, emit, shell, or disk writes. */
export function createTypeScriptService(workspaceRoot: string) {
  const root = ts.sys.realpath?.(workspaceRoot) ?? path.resolve(workspaceRoot);
  const libraryRoot = ts.sys.realpath?.(INSTALLED_LIBRARY_ROOT) ?? INSTALLED_LIBRARY_ROOT;
  let documents = new Map<string, { contents: string; version: number; revision: number }>();
  let nextRevision = 0;
  let projectDirectory = root;
  let lastConfigRefresh = 0;
  let projectVersion = 0;
  let files: string[] = [];
  let options: ts.CompilerOptions = {};
  let configuredFiles: string[] = [];
  let configuredOptions: ts.CompilerOptions = {};
  let configStamp = "";
  let inferredJavaScript = false;
  const inferredOptions: ts.CompilerOptions = {
    allowJs: true,
    checkJs: true,
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.ReactJSX,
    allowImportingTsExtensions: true,
    noEmit: true,
    plugins: [],
  };

  const allowedCache = new Map<string, boolean>();
  const mtimeCache = new Map<string, number>();
  const allowed = (file: string) => {
    const absolute = path.resolve(file);
    const cached = allowedCache.get(absolute);
    if (cached !== undefined) return cached;
    if (!isPathInside(root, absolute) && !isPathInside(libraryRoot, absolute)) {
      allowedCache.set(absolute, false);
      return false;
    }
    try {
      const real = ts.sys.realpath?.(absolute) ?? absolute;
      const ok = isPathInside(root, real) || isPathInside(libraryRoot, real);
      allowedCache.set(absolute, ok);
      return ok;
    } catch {
      allowedCache.set(absolute, false);
      return false;
    }
  };
  const resolve = (relative: string) => {
    if (path.isAbsolute(relative) || relative.includes("\0"))
      throw new Error("Expected a workspace-relative path.");
    const file = path.resolve(root, relative);
    if (!isPathInside(root, file) || !allowed(file))
      throw new Error("Language request escaped its workspace.");
    return file;
  };
  const readFile = (file: string) => {
    if (!allowed(file)) return undefined;
    const contents = documents.get(path.resolve(file))?.contents ?? ts.sys.readFile(file);
    return contents !== undefined && contents.length <= 2_000_000 ? contents : undefined;
  };
  const fileExists = (file: string) =>
    allowed(file) && (documents.has(path.resolve(file)) || ts.sys.fileExists(file));
  const readDirectory: NonNullable<ts.LanguageServiceHost["readDirectory"]> = (
    dir,
    extensions,
    excludes,
    includes,
    depth,
  ) =>
    allowed(dir)
      ? ts.sys
          .readDirectory(dir, extensions, excludes, includes, depth)
          .filter(allowed)
          .slice(0, MAX_PROJECT_FILES + 1)
      : [];

  const refreshConfig = (requestedFile: string) => {
    // Honor the nearest package configuration, not just a monorepo's root config.
    let directory = path.dirname(requestedFile);
    let configFile: string | undefined;
    while (isPathInside(root, directory)) {
      configFile = [
        path.join(directory, "tsconfig.json"),
        path.join(directory, "jsconfig.json"),
      ].find(fileExists);
      if (configFile || directory === root) break;
      directory = path.dirname(directory);
    }
    // The stamp names the configuration only, so alternating .ts/.js requests in one
    // project keep its program and semantic cache warm.
    const stamp = `${configFile ?? "inferred"}:${configFile ? ts.sys.getModifiedTime?.(configFile)?.getTime() : 0}`;
    // Refresh inherited configs/file lists periodically without scanning a project on every keystroke.
    if (stamp !== configStamp || Date.now() - lastConfigRefresh >= 2_000)
      parseConfig(configFile, stamp);
    // TS-only configurations reject JavaScript even when it is an open root.
    // Use an inferred project for those requests without enabling JS or changing
    // strictness in the configured TS project. Switching back restores its options.
    inferredJavaScript = JS_FILE_RE.test(requestedFile) && !configuredOptions.allowJs;
    files = inferredJavaScript ? [] : configuredFiles;
    options = inferredJavaScript ? inferredOptions : configuredOptions;
  };
  const parseConfig = (configFile: string | undefined, stamp: string) => {
    const baseDirectory = configFile ? path.dirname(configFile) : root;
    const config = configFile ? ts.readConfigFile(configFile, readFile) : undefined;
    if (config?.error)
      throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
    const parsed = ts.parseJsonConfigFileContent(
      config?.config ?? {
        compilerOptions: {
          allowJs: true,
          checkJs: true,
          target: "ESNext",
          module: "ESNext",
          moduleResolution: "Bundler",
          jsx: "react-jsx",
          allowImportingTsExtensions: true,
        },
        exclude: ["node_modules", ".git", "dist", "build"],
      },
      { ...ts.sys, readFile, fileExists, readDirectory },
      baseDirectory,
      { noEmit: true },
      configFile,
    );
    if (parsed.fileNames.length > MAX_PROJECT_FILES)
      throw new Error(
        "This project exceeds the language service's 10,000-file limit. Open a narrower workspace.",
      );
    configuredFiles = parsed.fileNames.filter(allowed);
    configuredOptions = { ...parsed.options, noEmit: true, plugins: [] };
    projectDirectory = baseDirectory;
    if (configStamp !== stamp) service.cleanupSemanticCache();
    configStamp = stamp;
    lastConfigRefresh = Date.now();
  };

  const host: ts.LanguageServiceHost = {
    getCompilationSettings: () => options,
    getScriptFileNames: () => [
      ...new Set([
        ...files,
        ...[...documents.keys()].filter((file) =>
          (inferredJavaScript ? JS_FILE_RE : SCRIPT_FILE_RE).test(file),
        ),
      ]),
    ],
    getScriptVersion: (file) => {
      const resolved = path.resolve(file);
      const openDoc = documents.get(resolved);
      if (openDoc !== undefined) return `buffer:${openDoc.revision}`;
      let mtime = mtimeCache.get(resolved);
      if (mtime === undefined) {
        mtime = allowed(resolved) ? (ts.sys.getModifiedTime?.(resolved)?.getTime() ?? 0) : 0;
        mtimeCache.set(resolved, mtime);
      }
      return `disk:${mtime}`;
    },
    getScriptSnapshot: (file) => {
      const text = readFile(file);
      return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
    },
    getCurrentDirectory: () => projectDirectory,
    // Library requests must use the same canonical root as the filesystem fence.
    getDefaultLibFileName: (compilerOptions) =>
      path.join(libraryRoot, ts.getDefaultLibFileName(compilerOptions)),
    getProjectVersion: () => String(projectVersion),
    useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
    readFile,
    fileExists,
    readDirectory,
    directoryExists: (dir) => allowed(dir) && ts.sys.directoryExists(dir),
    getDirectories: (dir) =>
      allowed(dir)
        ? ts.sys.getDirectories(dir).filter((name) => allowed(path.join(dir, name)))
        : [],
    realpath: (file) => (allowed(file) ? (ts.sys.realpath?.(file) ?? file) : file),
  };
  const service = ts.createLanguageService(host);
  const preferences: ts.UserPreferences = {
    includeCompletionsForModuleExports: false,
    includeCompletionsWithInsertText: true,
    includeInlayParameterNameHints: "all",
    includeInlayParameterNameHintsWhenArgumentMatchesName: false,
    includeInlayFunctionParameterTypeHints: true,
    includeInlayVariableTypeHints: true,
    includeInlayPropertyDeclarationTypeHints: true,
    includeInlayFunctionLikeReturnTypeHints: true,
    includeInlayEnumMemberValueHints: true,
  };
  const location = (file: string, span: ts.TextSpan): EditorLocation | undefined => {
    if (!isPathInside(root, file) || !allowed(file)) return undefined;
    const source = service.getProgram()?.getSourceFile(file);
    if (!source) return undefined;
    const start = source.getLineAndCharacterOfPosition(span.start);
    const end = source.getLineAndCharacterOfPosition(span.start + span.length);
    return {
      relativePath: path.relative(root, file).split(path.sep).join("/"),
      ...span,
      line: start.line,
      character: start.character,
      endLine: end.line,
      endCharacter: end.character,
    };
  };
  const fileEdits = (changes: readonly ts.FileTextChanges[]): EditorFileEdits[] => {
    if (changes.length > 200)
      throw new Error(
        "This refactoring affects more than 200 files. Narrow its scope before applying it.",
      );
    let total = 0;
    return changes.map((change) => {
      if (
        change.isNewFile ||
        !isPathInside(root, change.fileName) ||
        !allowed(change.fileName) ||
        path
          .relative(root, change.fileName)
          .split(path.sep)
          .some((part) => part === ".git" || part === "node_modules")
      ) {
        throw new Error(
          "This edit creates a file or changes a file outside the workspace; apply it manually.",
        );
      }
      const expectedContents = readFile(change.fileName);
      if (expectedContents === undefined) throw new Error("Cannot load the source for this edit.");
      total +=
        expectedContents.length +
        change.textChanges.reduce((sum, edit) => sum + edit.newText.length, 0);
      if (total > 8_000_000 || change.textChanges.length > 10_000)
        throw new Error(
          "This refactoring exceeds the safe edit transaction size. Narrow its scope before applying it.",
        );
      return {
        relativePath: path.relative(root, change.fileName).split(path.sep).join("/"),
        expectedContents,
        edits: change.textChanges.map(({ span, newText }) => ({ ...span, newText })),
      };
    });
  };
  const diagnostics = (file: string) =>
    [
      ...service.getSyntacticDiagnostics(file),
      ...service.getSemanticDiagnostics(file),
      ...service.getSuggestionDiagnostics(file),
    ].slice(0, MAX_RESULT_ITEMS);
  const diagnostic = (item: ts.Diagnostic): EditorDiagnostic => ({
    start: item.start ?? 0,
    length: item.length ?? 0,
    severity:
      item.category === ts.DiagnosticCategory.Error
        ? "error"
        : item.category === ts.DiagnosticCategory.Warning
          ? "warning"
          : item.category === ts.DiagnosticCategory.Suggestion
            ? "hint"
            : "info",
    message: ts.flattenDiagnosticMessageText(item.messageText, "\n"),
    code: item.code,
    unnecessary: item.reportsUnnecessary === true,
    deprecated: item.reportsDeprecated === true,
  });

  return {
    dispose: () => {
      allowedCache.clear();
      mtimeCache.clear();
      service.dispose();
    },
    request(input: EditorIntelligenceInput): EditorIntelligenceResult {
      allowedCache.clear();
      mtimeCache.clear();
      if (input.documents.reduce((sum, doc) => sum + doc.contents.length, 0) > 8_000_000)
        throw new Error("Open document snapshots exceed 8 MB.");
      documents = new Map(
        input.documents.map((doc) => {
          const absolute = resolve(doc.relativePath);
          const previous = documents.get(absolute);
          return [
            absolute,
            {
              contents: doc.contents,
              version: doc.version,
              revision: previous?.contents === doc.contents ? previous.revision : ++nextRevision,
            },
          ];
        }),
      );
      const file = resolve(input.relativePath);
      const document = documents.get(file);
      if (!document) throw new Error("A current document snapshot is required.");
      if (
        input.offset > document.contents.length ||
        input.offset + input.length > document.contents.length
      )
        throw new Error("Invalid document range.");
      projectVersion++;
      refreshConfig(file);
      const base = { version: document.version };
      const formatting: ts.FormatCodeSettings = {
        indentSize: input.tabSize || 2,
        tabSize: input.tabSize || 2,
        convertTabsToSpaces: input.insertSpaces ?? true,
        newLineCharacter: "\n",
        semicolons: ts.SemicolonPreference.Ignore,
      };
      const span = { start: input.offset, length: input.length };
      switch (input.operation) {
        case "completion": {
          const result = service.getCompletionsAtPosition(file, input.offset, preferences);
          const word = identifierSuffixBefore(document.contents, input.offset);
          return {
            ...base,
            completions: (result?.entries ?? []).slice(0, MAX_RESULT_ITEMS).map((entry) => {
              const item: {
                label: string;
                kind: string;
                sortText: string;
                insertText: string;
                replacement: { start: number; length: number };
                source?: string;
              } = {
                label: entry.name,
                kind: entry.kind,
                sortText: entry.sortText,
                insertText: entry.insertText ?? entry.name,
                replacement: entry.replacementSpan ??
                  result?.optionalReplacementSpan ?? {
                    start: input.offset - word.length,
                    length: word.length,
                  },
              };
              if (entry.source) {
                item.source = entry.source;
              }
              return item;
            }),
          };
        }
        case "completionResolve": {
          if (!input.query) return base;
          const result = service.getCompletionEntryDetails(
            file,
            input.offset,
            input.query,
            formatting,
            input.completionSource,
            preferences,
            undefined,
          );
          return result
            ? {
                ...base,
                text: `${display(result.displayParts)}\n\n${display(result.documentation)}`,
              }
            : base;
        }
        case "hover": {
          const result = service.getQuickInfoAtPosition(file, input.offset);
          return result
            ? {
                ...base,
                text: `${display(result.displayParts)}\n\n${display(result.documentation)}`,
                span: result.textSpan,
              }
            : base;
        }
        case "signature": {
          const result = service.getSignatureHelpItems(file, input.offset, undefined);
          return result
            ? {
                ...base,
                activeSignature: result.selectedItemIndex,
                activeParameter: result.argumentIndex,
                signatures: result.items.map((item) => ({
                  label:
                    display(item.prefixDisplayParts) +
                    item.parameters
                      .map((p) => display(p.displayParts))
                      .join(display(item.separatorDisplayParts)) +
                    display(item.suffixDisplayParts),
                  documentation: display(item.documentation),
                  parameters: item.parameters.map((p) => ({
                    label: display(p.displayParts),
                    documentation: display(p.documentation),
                  })),
                })),
              }
            : base;
        }
        case "definition":
        case "typeDefinition":
        case "references": {
          const entries =
            input.operation === "typeDefinition"
              ? service.getTypeDefinitionAtPosition(file, input.offset)
              : input.operation === "references"
                ? service.getReferencesAtPosition(file, input.offset)
                : service.getDefinitionAtPosition(file, input.offset);
          return {
            ...base,
            locations: (entries ?? []).slice(0, MAX_RESULT_ITEMS).flatMap((entry) => {
              const value = location(entry.fileName, entry.textSpan);
              return value ? [value] : [];
            }),
          };
        }
        case "rename": {
          const info = service.getRenameInfo(file, input.offset, {
            allowRenameOfImportPath: false,
          });
          if (!info.canRename) throw new Error(info.localizedErrorMessage);
          if (!input.newName || !VALID_IDENTIFIER_RE.test(input.newName))
            throw new Error("Enter a valid identifier.");
          const changes = new Map<string, ts.TextChange[]>();
          for (const item of service.findRenameLocations(file, input.offset, false, false, true) ??
            []) {
            const edits = changes.get(item.fileName) ?? [];
            edits.push({
              span: item.textSpan,
              newText: (item.prefixText ?? "") + input.newName + (item.suffixText ?? ""),
            });
            changes.set(item.fileName, edits);
          }
          // Identifier characters alone do not make a valid binding name (for
          // example `class`). Parse the actual edits so reserved property names
          // and contextual keywords remain legal in their original context.
          const renamedFiles = fileEdits(
            [...changes].map(([fileName, textChanges]) => ({ fileName, textChanges })),
          );
          for (const change of renamedFiles) {
            const fileName = resolve(change.relativePath);
            const sortedEdits = change.edits.toSorted((a, b) => a.start - b.start);
            const parts: string[] = [];
            let cursor = 0;
            for (const edit of sortedEdits) {
              parts.push(change.expectedContents.slice(cursor, edit.start), edit.newText);
              cursor = edit.start + edit.length;
            }
            parts.push(change.expectedContents.slice(cursor));
            const renamed = parts.join("");
            const validate = (contents: string) => {
              const source = ts.createSourceFile(
                fileName,
                contents,
                options.target ?? ts.ScriptTarget.ESNext,
                true,
              );
              const validationOptions = { ...options, noLib: true, noResolve: true };
              const program = ts.createProgram([fileName], validationOptions, {
                ...ts.createCompilerHost(validationOptions),
                getSourceFile: (requested) =>
                  path.resolve(requested) === fileName ? source : undefined,
                fileExists: () => false,
                readFile: () => undefined,
                directoryExists: () => false,
                getDirectories: () => [],
              });
              // Some invalid names (`let` in a const declaration, `yield` in a
              // module) are context diagnostics, not parser errors. Compare
              // both versions in the same isolated, disk-free environment.
              return [
                ...program.getSyntacticDiagnostics(source),
                ...program.getSemanticDiagnostics(source),
              ];
            };
            const existing = new Map<number, number>();
            for (const diagnostic of validate(change.expectedContents)) {
              existing.set(diagnostic.code, (existing.get(diagnostic.code) ?? 0) + 1);
            }
            for (const diagnostic of validate(renamed)) {
              const remaining = existing.get(diagnostic.code) ?? 0;
              if (!remaining) throw new Error("Enter a valid identifier for this location.");
              existing.set(diagnostic.code, remaining - 1);
            }
          }
          return {
            ...base,
            span: info.triggerSpan,
            edits: renamedFiles,
          };
        }
        case "documentSymbols": {
          const symbols: NonNullable<EditorIntelligenceResult["symbols"]>[number][] = [];
          const visit = (item: ts.NavigationTree, container: string) => {
            if (symbols.length >= MAX_RESULT_ITEMS) return;
            const loc = location(file, item.nameSpan ?? item.spans[0]!);
            const extent = location(file, item.spans[0]!);
            if (loc)
              symbols.push({
                name: item.text,
                kind: item.kind,
                containerName: container,
                location: loc,
                ...(extent ? { extent } : {}),
              });
            if (symbols.length >= MAX_RESULT_ITEMS || !item.childItems) return;
            for (const child of item.childItems) {
              visit(child, item.text);
              if (symbols.length >= MAX_RESULT_ITEMS) return;
            }
          };
          // The root is the script, or the quoted module name of an ES module; neither is a symbol.
          for (const child of service.getNavigationTree(file).childItems ?? []) {
            visit(child, "");
            if (symbols.length >= MAX_RESULT_ITEMS) break;
          }
          return { ...base, symbols };
        }
        case "workspaceSymbols":
          return {
            ...base,
            symbols: service
              .getNavigateToItems(input.query ?? "", MAX_RESULT_ITEMS)
              .flatMap((item) => {
                const loc = location(item.fileName, item.textSpan);
                return loc
                  ? [
                      {
                        name: item.name,
                        kind: item.kind,
                        containerName: item.containerName ?? "",
                        location: loc,
                      },
                    ]
                  : [];
              }),
          };
        case "diagnostics":
          return { ...base, diagnostics: diagnostics(file).map(diagnostic) };
        case "codeActions": {
          const codes = diagnostics(file)
            .filter(
              (item) =>
                (item.start ?? 0) <= span.start + span.length &&
                (item.start ?? 0) + (item.length ?? 0) >= span.start,
            )
            .map((item) => item.code);
          const actions: NonNullable<EditorIntelligenceResult["actions"]>[number][] = [];
          for (const fix of service.getCodeFixesAtPosition(
            file,
            span.start,
            span.start + span.length,
            codes,
            formatting,
            preferences,
          )) {
            // Commands may invoke external tools. Only purely textual changes are offered.
            if (fix.commands?.length) continue;
            try {
              actions.push({
                title: fix.description,
                kind: "quickfix",
                edits: fileEdits(fix.changes),
              });
            } catch {
              /* Unsafe or file-creating fixes are not advertised. */
            }
          }
          for (const refactor of service.getApplicableRefactors(
            file,
            { pos: span.start, end: span.start + span.length },
            preferences,
          )) {
            for (const action of refactor.actions) {
              if (action.notApplicableReason) continue;
              try {
                const result = service.getEditsForRefactor(
                  file,
                  formatting,
                  { pos: span.start, end: span.start + span.length },
                  refactor.name,
                  action.name,
                  preferences,
                );
                if (result && !result.commands?.length)
                  actions.push({
                    title: action.description,
                    kind: "refactor",
                    edits: fileEdits(result.edits),
                  });
              } catch {
                /* Only edits representable by the native document transaction are offered. */
              }
            }
          }
          return { ...base, actions };
        }
        case "format":
          return {
            ...base,
            edits: fileEdits([
              {
                fileName: file,
                textChanges: input.length
                  ? service.getFormattingEditsForRange(
                      file,
                      span.start,
                      span.start + span.length,
                      formatting,
                    )
                  : service.getFormattingEditsForDocument(file, formatting),
              },
            ]),
          };
        case "organizeImports":
          return {
            ...base,
            edits: fileEdits(
              service.organizeImports({ type: "file", fileName: file }, formatting, preferences),
            ),
          };
        case "inlayHints":
          return {
            ...base,
            hints: service
              .provideInlayHints(
                file,
                span.length ? span : { start: 0, length: document.contents.length },
                preferences,
              )
              .slice(0, MAX_RESULT_ITEMS)
              .map((hint) => ({
                offset: hint.position,
                text: hint.text,
                kind: hint.kind === ts.InlayHintKind.Parameter ? "parameter" : "type",
                whitespaceBefore: hint.whitespaceBefore ?? false,
                whitespaceAfter: hint.whitespaceAfter ?? false,
              })),
          };
        case "folding":
          return {
            ...base,
            folding: service
              .getOutliningSpans(file)
              .slice(0, MAX_RESULT_ITEMS)
              .map((item) => item.textSpan),
          };
      }
    },
  };
}

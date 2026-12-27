import { createHash } from "node:crypto";
import { ARTIFACT_MAX_HTML_BYTES, type ArtifactSource } from "@qooqi/contracts";
import { promisify } from "node:util";
import { brotliDecompress } from "node:zlib";

const brotliDecompressAsync = promisify(brotliDecompress);

/** Inverse of `encodeArtifactReact` in scripts/buildArtifactReact.ts. */
export async function decodeArtifactReactRuntime(encoded: string): Promise<string> {
  return (await brotliDecompressAsync(Buffer.from(encoded, "base64"))).toString("utf8");
}

declare const __QOOQI_ARTIFACT_REACT_BR__: string;
let runtime: string | undefined;
async function reactRuntime() {
  if (runtime !== undefined) return runtime;
  runtime =
    typeof __QOOQI_ARTIFACT_REACT_BR__ === "string"
      ? await decodeArtifactReactRuntime(__QOOQI_ARTIFACT_REACT_BR__)
      : (await import("../scripts/buildArtifactReact.ts")).buildArtifactReact();
  return runtime;
}

const RENDERED_JSX_CACHE_MAX_ENTRIES = 32;
const renderedJsxCache = new Map<string, string>();

function rememberRenderedJsx(key: string, html: string): void {
  renderedJsxCache.delete(key);
  renderedJsxCache.set(key, html);
  if (renderedJsxCache.size > RENDERED_JSX_CACHE_MAX_ENTRIES) {
    const oldest = renderedJsxCache.keys().next();
    if (!oldest.done) renderedJsxCache.delete(oldest.value);
  }
}

export async function renderArtifact(draft: ArtifactSource): Promise<string> {
  if (draft.language === "html") return draft.source;
  const cacheKey = createHash("sha256").update(draft.source).digest("hex");
  const cached = renderedJsxCache.get(cacheKey);
  if (cached !== undefined) {
    rememberRenderedJsx(cacheKey, cached);
    return cached;
  }
  // Transpile a single script as data; never load, typecheck, resolve imports from, or execute a user project in the host process.
  const ts = await import("typescript");
  const result = ts.transpileModule(draft.source, {
    fileName: "artifact.jsx",
    compilerOptions: {
      jsx: ts.JsxEmit.React,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
    },
    reportDiagnostics: true,
  });
  const problem = result.diagnostics?.find((d) => d.category === ts.DiagnosticCategory.Error);
  if (problem) throw new Error(ts.flattenDiagnosticMessageText(problem.messageText, " "));
  const script = result.outputText.replace(/<\/script/gi, "<\\/script");
  const html = `<meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div>
<script>${await reactRuntime()}</script><script type="module">
${script}
ReactDOM.createRoot(document.getElementById("root")).render(React.createElement(App));
</script>`;
  if (Buffer.byteLength(html) > ARTIFACT_MAX_HTML_BYTES)
    throw new Error("The generated page is too large. Simplify the component.");
  rememberRenderedJsx(cacheKey, html);
  return html;
}

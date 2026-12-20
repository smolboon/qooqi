// FILE: browserSessionPolicy.ts
// Purpose: Owns the persistent Electron browser session identity and popup security policy.
// Layer: Desktop browser infrastructure

import {
  app,
  net,
  session,
  type BrowserWindow,
  type BrowserWindowConstructorOptions,
  type DownloadItem,
  type Session,
  type WebContents,
} from "electron";
import {
  buildAcceptLanguageHeader,
  buildChromeClientHints,
  deriveChromeUserAgent,
} from "@qooqi/shared/browserSession";
import { LOCAL_HTML_PREVIEW_SCHEME, LocalHtmlPreviewRegistry } from "./localHtmlPreviewProtocol";

export const BROWSER_SESSION_PARTITION = "persist:qooqi-browser";
const MAX_WEB_MCP_POLICY_ENTRIES = 512;

export interface BrowserSessionDownloadEvent {
  readonly event: Electron.Event;
  readonly item: DownloadItem;
  readonly webContents: WebContents;
}

export type BrowserSessionDownloadListener = (event: BrowserSessionDownloadEvent) => void;

type ResponseHeaders = Readonly<Record<string, string | readonly string[] | undefined>>;

const EXPLICIT_TOOLS_DIRECTIVE_RE = /(?:^|,)\s*tools\s*=/iu;
const TOOLS_DIRECTIVE_RE = /(?:^|,)\s*tools\s*=\s*(\*|\([^)]*\))/giu;
const ALLOWLIST_ENTRY_RE = /(?:^|\s)(self|'self'|"[^"]+")(?=\s|$)/giu;
const SELF_ENTRY_RE = /^(?:self|'self')$/iu;

export function isWebMcpCompatibilityAllowedByHeaders(
  url: string,
  headers: ResponseHeaders | undefined,
): boolean {
  if (!headers) return true;
  const values: string[] = [];
  for (const name of Object.keys(headers)) {
    if (name.toLowerCase() !== "permissions-policy") continue;
    const value = headers[name];
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) values.push(value[i]!);
    } else if (typeof value === "string" && value.length > 0) {
      values.push(value);
    }
  }
  if (values.length === 0) return true;

  const policy = values.length === 1 ? values[0]! : values.join(",");
  const explicitToolsDirective = EXPLICIT_TOOLS_DIRECTIVE_RE.test(policy);
  if (!explicitToolsDirective) return true;
  const directives = [...policy.matchAll(TOOLS_DIRECTIVE_RE)];
  if (directives.length !== 1) return false;
  const allowList = directives[0]?.[1];
  if (allowList === "*") return true;
  if (!allowList?.startsWith("(") || !allowList.endsWith(")")) return false;

  const entries =
    allowList
      .slice(1, -1)
      .match(ALLOWLIST_ENTRY_RE)
      ?.map((entry) => entry.trim()) ?? [];
  if (entries.some((entry) => SELF_ENTRY_RE.test(entry))) return true;
  let pageOrigin: string;
  try {
    pageOrigin = new URL(url).origin;
  } catch {
    return false;
  }
  return entries.some((entry) => {
    if (!entry.startsWith('"') || !entry.endsWith('"')) return false;
    try {
      return new URL(entry.slice(1, -1)).origin === pageOrigin;
    } catch {
      return false;
    }
  });
}

function replaceRequestHeadersCaseInsensitive(
  headers: Record<string, string>,
  replacementEntries: readonly (readonly [string, string])[],
  replacementNamesByLower: ReadonlySet<string>,
): Record<string, string> {
  for (const existing of Object.keys(headers)) {
    if (replacementNamesByLower.has(existing.toLowerCase())) {
      delete headers[existing];
    }
  }
  for (let index = 0; index < replacementEntries.length; index += 1) {
    const [name, value] = replacementEntries[index]!;
    headers[name] = value;
  }
  return headers;
}

export class BrowserSessionPolicy {
  private readonly localHtmlPreviews = new LocalHtmlPreviewRegistry();
  private readonly webMcpCompatibilityAllowedByWebContentsId = new Map<number, boolean>();
  private spoofedUserAgent: string | null = null;
  private configured = false;
  private configuredSession: Session | null = null;
  private willDownloadListener:
    | ((event: Electron.Event, item: DownloadItem, webContents: WebContents) => void)
    | null = null;

  constructor(private readonly onWillDownload?: BrowserSessionDownloadListener) {}

  private resolveUserAgent(): string {
    if (this.spoofedUserAgent === null) {
      this.spoofedUserAgent = deriveChromeUserAgent(app.userAgentFallback, [app.getName()]);
    }
    return this.spoofedUserAgent;
  }

  ensureConfigured(): void {
    if (this.configured) {
      return;
    }
    try {
      const partitionSession = session.fromPartition(BROWSER_SESSION_PARTITION);
      const userAgent = this.resolveUserAgent();
      partitionSession.setUserAgent(userAgent);

      const clientHints = buildChromeClientHints(userAgent, process.platform);
      const acceptLanguage = buildAcceptLanguageHeader(app.getPreferredSystemLanguages());
      const replacementEntries = Object.entries({
        "User-Agent": userAgent,
        ...(acceptLanguage ? { "Accept-Language": acceptLanguage } : {}),
        ...clientHints,
      });
      const replacementNamesByLower = new Set(
        replacementEntries.map(([name]) => name.toLowerCase()),
      );
      partitionSession.webRequest.onBeforeSendHeaders((details, callback) => {
        const requestHeaders = replaceRequestHeadersCaseInsensitive(
          details.requestHeaders,
          replacementEntries,
          replacementNamesByLower,
        );
        callback({ requestHeaders });
      });
      partitionSession.webRequest.onHeadersReceived((details, callback) => {
        const webContentsId = details.webContentsId;
        if (
          details.resourceType === "mainFrame" &&
          typeof webContentsId === "number" &&
          webContentsId >= 0
        ) {
          this.webMcpCompatibilityAllowedByWebContentsId.delete(webContentsId);
          this.webMcpCompatibilityAllowedByWebContentsId.set(
            webContentsId,
            isWebMcpCompatibilityAllowedByHeaders(details.url, details.responseHeaders),
          );
          while (this.webMcpCompatibilityAllowedByWebContentsId.size > MAX_WEB_MCP_POLICY_ENTRIES) {
            this.webMcpCompatibilityAllowedByWebContentsId.delete(
              this.webMcpCompatibilityAllowedByWebContentsId.keys().next().value as number,
            );
          }
        }
        callback({});
      });
      partitionSession.protocol.handle(LOCAL_HTML_PREVIEW_SCHEME, async (request) => {
        if (request.method !== "GET" && request.method !== "HEAD") {
          return new Response("Method not allowed", { status: 405 });
        }
        const fileUrl = await this.localHtmlPreviews.resolveRequestFileUrl(request.url);
        if (!fileUrl) {
          return new Response("Not found", { status: 404 });
        }
        return net.fetch(fileUrl, { method: request.method });
      });
      const onWillDownload = this.onWillDownload;
      if (onWillDownload) {
        const listener = (event: Electron.Event, item: DownloadItem, webContents: WebContents) => {
          onWillDownload({ event, item, webContents });
        };
        partitionSession.on("will-download", listener);
        this.willDownloadListener = listener;
      }
      this.configuredSession = partitionSession;
      this.configured = true;
    } catch {
      // Session creation can race Electron readiness. Retrying the next call preserves the
      // per-WebContents fallback without permanently disabling partition configuration.
      this.configured = false;
    }
  }

  dispose(): void {
    const partitionSession = this.configuredSession;
    const listener = this.willDownloadListener;
    this.configuredSession = null;
    this.willDownloadListener = null;
    this.configured = false;
    this.localHtmlPreviews.clear();
    this.webMcpCompatibilityAllowedByWebContentsId.clear();
    if (!partitionSession) {
      return;
    }
    try {
      if (listener) {
        partitionSession.removeListener("will-download", listener);
      }
      partitionSession.webRequest.onBeforeSendHeaders(null);
      partitionSession.webRequest.onHeadersReceived(null);
      partitionSession.protocol.unhandle(LOCAL_HTML_PREVIEW_SCHEME);
    } catch {
      // Electron may already be tearing the session down during app quit.
      // The manager reference is cleared above, so no retained callback remains here.
    }
  }

  applyUserAgent(webContents: Pick<WebContents, "setUserAgent">): void {
    webContents.setUserAgent(this.resolveUserAgent());
  }

  isWebMcpCompatibilityAllowed(webContentsId: number): boolean {
    return this.webMcpCompatibilityAllowedByWebContentsId.get(webContentsId) === true;
  }

  resolveRuntimeUrl(url: string): string {
    return this.localHtmlPreviews.toRuntimeUrl(url);
  }

  resolveDisplayUrl(url: string): string {
    return this.localHtmlPreviews.toDisplayUrl(url);
  }

  buildOAuthPopupWindowOptions(parent: BrowserWindow | null): BrowserWindowConstructorOptions {
    return {
      width: 480,
      height: 640,
      resizable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      autoHideMenuBar: true,
      skipTaskbar: true,
      title: "Sign in",
      ...(parent ? { parent } : {}),
      webPreferences: {
        // Apply before Electron creates the child that the browser manager adopts.
        focusOnNavigation: false,
        partition: BROWSER_SESSION_PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    };
  }
}

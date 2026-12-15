import { Schema } from "effect";

import { IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas";

// Connectors: remote and local MCP servers approved in Settings or chat.
// Qooqi owns credentials, process configuration, and provider-session proxies.

export const McpConnectorId = TrimmedNonEmptyString;
export type McpConnectorId = typeof McpConnectorId.Type;

/**
 * "oauth": Qooqi-held OAuth tokens; "none": anonymous / unauthenticated;
 * "api-key-header": server-injected HTTP auth header; "api-key-env": server-injected stdio env vars.
 */
export const McpConnectorAuthKind = Schema.Literals([
  "oauth",
  "none",
  "api-key-header",
  "api-key-env",
]);
export type McpConnectorAuthKind = typeof McpConnectorAuthKind.Type;

/** "needs-auth": the refresh token or API key stopped working; reconnecting updates credentials. */
export const McpConnectorStatus = Schema.Literals(["connected", "unreachable", "needs-auth"]);
export type McpConnectorStatus = typeof McpConnectorStatus.Type;

/** Safe HTTP header name pattern for server-side API-key injection. */
export const McpConnectorHeaderName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[A-Za-z][A-Za-z0-9-]*$/u),
);
export type McpConnectorHeaderName = typeof McpConnectorHeaderName.Type;

/** Safe environment variable record for stdio / `api-key-env` connectors. */
const McpConnectorEnvRecord = Schema.Record(
  Schema.String.check(Schema.isMaxLength(128), Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/u)),
  Schema.String.check(Schema.isMaxLength(32768)),
);

/**
 * Redacted non-secret metadata for API-key credentials. Raw keys and env values
 * stay inside Qooqi's 0600 server secret store and are never serialized to clients.
 */
export const McpConnectorSecretMetadata = Schema.Struct({
  configured: Schema.Boolean,
  /** Non-reversible short SHA-256 fingerprint (e.g. `sha256:a1b2c3d4e5f6`). */
  fingerprint: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(32))),
  /** Non-secret HTTP header name for `api-key-header` connectors. */
  headerName: Schema.optional(McpConnectorHeaderName),
  /** Non-secret header value prefix (e.g. `Bearer ` or empty string). */
  headerPrefix: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
  /** Non-secret environment variable names for `api-key-env` connectors. */
  envKeys: Schema.optional(Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(128)))),
});
export type McpConnectorSecretMetadata = typeof McpConnectorSecretMetadata.Type;

const McpConnectorFields = {
  connectorId: McpConnectorId,
  /** Catalog key, or null for a custom URL/command. */
  presetId: Schema.NullOr(TrimmedNonEmptyString),
  name: TrimmedNonEmptyString,
  /** MCP server name provider sessions see, e.g. `supabase_connector`. */
  serverName: TrimmedNonEmptyString,
  authKind: McpConnectorAuthKind,
  /** Non-secret setup hint so reconnect can display the current redirect URL. */
  usesOwnOAuthApp: Schema.optional(Schema.Boolean),
  /** Redacted API-key credential presence and fingerprint metadata; never contains secrets. */
  secretMetadata: Schema.optional(McpConnectorSecretMetadata),
  status: McpConnectorStatus,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
};

const StdioFields = {
  command: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)),
  args: Schema.Array(Schema.String.check(Schema.isMaxLength(8192))).check(Schema.isMaxLength(128)),
  cwd: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(4096))),
};

/** Private connection configuration. Environment values belong only in the secret store. */
export const McpConnectorTransport = Schema.Union([
  Schema.Struct({ transport: Schema.Literal("remote-http"), url: TrimmedNonEmptyString }),
  Schema.Struct({ transport: Schema.Literal("local-http"), url: TrimmedNonEmptyString }),
  Schema.Struct({
    transport: Schema.Literal("stdio"),
    ...StdioFields,
    env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  }),
]);
export type McpConnectorTransport = typeof McpConnectorTransport.Type;

/** Public records never contain OAuth credentials or environment values. */
export const McpConnector = Schema.Union([
  Schema.Struct({
    ...McpConnectorFields,
    // Older hosts omit transport for remote HTTP connectors.
    transport: Schema.optional(Schema.Literals(["remote-http", "local-http"])),
    url: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    ...McpConnectorFields,
    transport: Schema.Literal("stdio"),
    ...StdioFields,
    envKeys: Schema.Array(Schema.String),
  }),
]);
export type McpConnector = typeof McpConnector.Type;

/**
 * Exactly one of `presetId`, `url`, or `command`; `name` only labels a custom target.
 * `clientId`/`clientSecret` are the user's own OAuth app, for servers that do
 * not register clients themselves (Slack, Google).
 * `apiKey` + optional `headerName`/`headerPrefix` configure `api-key-header` auth;
 * `env` configures stdio / `api-key-env` process environment injection.
 */
const HttpConnectFields = {
  name: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(60))),
  clientId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
  clientSecret: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
  apiKey: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(8192))),
  headerName: Schema.optional(McpConnectorHeaderName),
  headerPrefix: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
};
export const McpConnectorConnectInput = Schema.Union([
  Schema.Struct({
    ...HttpConnectFields,
    presetId: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
    /** Environment variables for catalog `stdio` / `api-key-env` presets. */
    env: Schema.optional(McpConnectorEnvRecord),
    /** Optional working directory for catalog `stdio` presets. */
    cwd: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(4096))),
  }).annotate({ parseOptions: { onExcessProperty: "error" } }),
  Schema.Struct({
    ...HttpConnectFields,
    url: TrimmedNonEmptyString.check(Schema.isMaxLength(2048)),
  }).annotate({ parseOptions: { onExcessProperty: "error" } }),
  Schema.Struct({
    name: TrimmedNonEmptyString.check(Schema.isMaxLength(60)),
    ...StdioFields,
    env: Schema.optional(McpConnectorEnvRecord),
    authKind: Schema.optional(Schema.Literals(["none", "api-key-env"])),
  }).annotate({ parseOptions: { onExcessProperty: "error" } }),
]);
export type McpConnectorConnectInput = typeof McpConnectorConnectInput.Type;

/**
 * Signs in again to a saved connector, or rotates its server-stored API key / env secrets.
 */
export const McpConnectorReconnectInput = Schema.Struct({
  connectorId: McpConnectorId,
  apiKey: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(8192))),
  headerName: Schema.optional(McpConnectorHeaderName),
  headerPrefix: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
  env: Schema.optional(McpConnectorEnvRecord),
}).annotate({ parseOptions: { onExcessProperty: "error" } });
export type McpConnectorReconnectInput = typeof McpConnectorReconnectInput.Type;

/**
 * What `server.connectMcpConnector` takes. A paired device reconnects by id,
 * since it sees each connector's URL cut to its origin.
 */
export const McpConnectorConnectRequest = Schema.Union([
  McpConnectorConnectInput,
  McpConnectorReconnectInput,
]);
export type McpConnectorConnectRequest = typeof McpConnectorConnectRequest.Type;

/** Connect failed because the server needs the user's own OAuth app. */
export const MCP_CONNECTOR_CLIENT_REQUIRED_ERROR_CODE = "mcp-connector-client-required";

/** Connect failed because the connector requires an API key or env secret. */
export const MCP_CONNECTOR_API_KEY_REQUIRED_ERROR_CODE = "mcp-connector-api-key-required";

/** Where an OAuth app must send the user back, for its redirect URL setting. */
export const McpConnectorSetup = Schema.Struct({
  redirectUrl: TrimmedNonEmptyString,
});
export type McpConnectorSetup = typeof McpConnectorSetup.Type;

/**
 * `authorizationUrl` is set when the user must sign in: open it in the
 * browser; the connector appears in the list once the callback completes.
 * `connector` is set when the server needed no sign-in and is connected.
 */
export const McpConnectorConnectResult = Schema.Struct({
  authorizationUrl: Schema.NullOr(TrimmedNonEmptyString),
  connector: Schema.NullOr(McpConnector),
});
export type McpConnectorConnectResult = typeof McpConnectorConnectResult.Type;

export const McpConnectorDisconnectInput = Schema.Struct({
  connectorId: McpConnectorId,
});
export type McpConnectorDisconnectInput = typeof McpConnectorDisconnectInput.Type;

export const McpConnectorDisconnectResult = Schema.Struct({
  disconnected: Schema.Boolean,
});
export type McpConnectorDisconnectResult = typeof McpConnectorDisconnectResult.Type;

/**
 * Pending proposals are inert until someone resolves them: the owner UI, or a
 * paired device for every proposal except accepting a stdio connector.
 */
export const McpConnectorProposal = Schema.Struct({
  proposalId: TrimmedNonEmptyString,
  threadId: TrimmedNonEmptyString,
  action: Schema.Literals(["add", "remove"]),
  state: Schema.Literals(["pending", "accepted", "dismissed"]),
  connector: McpConnector,
  source: Schema.optional(Schema.String),
});
export type McpConnectorProposal = typeof McpConnectorProposal.Type;

export const McpConnectorResolveProposalInput = Schema.Struct({
  proposalId: TrimmedNonEmptyString,
  resolution: Schema.Literals(["accepted", "dismissed"]),
});
export type McpConnectorResolveProposalInput = typeof McpConnectorResolveProposalInput.Type;

export const McpConnectorResolveProposalResult = Schema.Struct({
  proposal: McpConnectorProposal,
  authorizationUrl: Schema.NullOr(TrimmedNonEmptyString),
});
export type McpConnectorResolveProposalResult = typeof McpConnectorResolveProposalResult.Type;

/** A paired device tried to approve a connector that runs a command on this computer. */
export const MCP_CONNECTOR_OWNER_APPROVAL_REQUIRED_ERROR_CODE =
  "mcp-connector-owner-approval-required";

/**
 * A proposal as a paired device may see it: enough for an approval card, never
 * a URL path, query, process command, arguments, environment keys or source.
 */
export const McpConnectorPairedProposal = Schema.Struct({
  proposalId: TrimmedNonEmptyString,
  threadId: TrimmedNonEmptyString,
  action: Schema.Literals(["add", "remove"]),
  state: Schema.Literals(["pending", "accepted", "dismissed"]),
  name: TrimmedNonEmptyString,
  presetId: Schema.NullOr(TrimmedNonEmptyString),
  transport: Schema.Literals(["remote-http", "local-http", "stdio"]),
  /** URL origin of an HTTP connector; null for stdio. */
  origin: Schema.NullOr(TrimmedNonEmptyString),
  authKind: McpConnectorAuthKind,
  /** False only for adding a stdio connector, which the owner approves on this computer. */
  pairedApprovable: Schema.Boolean,
});
export type McpConnectorPairedProposal = typeof McpConnectorPairedProposal.Type;

export const McpConnectorGetProposalInput = Schema.Struct({
  proposalId: TrimmedNonEmptyString,
});
export type McpConnectorGetProposalInput = typeof McpConnectorGetProposalInput.Type;

/**
 * The OAuth redirect a paired device caught on its own loopback, relayed to the
 * same single-use `state` check the browser callback uses.
 */
export const McpConnectorCompleteAuthorizationInput = Schema.Struct({
  state: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(512)),
  code: Schema.optional(Schema.String.check(Schema.isMaxLength(4096))),
  error: Schema.optional(Schema.String.check(Schema.isMaxLength(256))),
  errorDescription: Schema.optional(Schema.String.check(Schema.isMaxLength(2048))),
});
export type McpConnectorCompleteAuthorizationInput =
  typeof McpConnectorCompleteAuthorizationInput.Type;

export const McpConnectorCompleteAuthorizationResult = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), name: Schema.String }),
  Schema.Struct({ ok: Schema.Literal(false), title: Schema.String, message: Schema.String }),
]);
export type McpConnectorCompleteAuthorizationResult =
  typeof McpConnectorCompleteAuthorizationResult.Type;

// ---------------------------------------------------------------------------
// Remote-served & bundled MCP Connector Catalog schemas (schemaVersion: 1)
// ---------------------------------------------------------------------------

export const McpConnectorCatalogCategory = Schema.Literals([
  "popular",
  "developer",
  "productivity",
  "data",
  "communication",
  "design",
  "search",
  "automation",
]);
export type McpConnectorCatalogCategory = typeof McpConnectorCatalogCategory.Type;

export const McpConnectorCatalogEnvVar = Schema.Struct({
  name: TrimmedNonEmptyString.check(
    Schema.isMaxLength(128),
    Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/u),
  ),
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  description: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(240))),
  required: Schema.Boolean,
  secret: Schema.Boolean,
  placeholder: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(80))),
}).annotate({ parseOptions: { onExcessProperty: "error" } });
export type McpConnectorCatalogEnvVar = typeof McpConnectorCatalogEnvVar.Type;

export const McpConnectorCatalogAuth = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("oauth"),
    requiresOwnApp: Schema.optional(Schema.Boolean),
    appSetupUrl: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(2048))),
  }).annotate({ parseOptions: { onExcessProperty: "error" } }),
  Schema.Struct({
    kind: Schema.Literal("none"),
  }).annotate({ parseOptions: { onExcessProperty: "error" } }),
  Schema.Struct({
    kind: Schema.Literal("api-key-header"),
    headerName: McpConnectorHeaderName,
    /** Prefix prepended before the API key, e.g. `Bearer ` or `""`. */
    headerPrefix: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
    keyLabel: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(80))),
    keySetupUrl: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(2048))),
  }).annotate({ parseOptions: { onExcessProperty: "error" } }),
  Schema.Struct({
    kind: Schema.Literal("api-key-env"),
    envVars: Schema.Array(McpConnectorCatalogEnvVar).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(16),
    ),
    keySetupUrl: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(2048))),
  }).annotate({ parseOptions: { onExcessProperty: "error" } }),
]);
export type McpConnectorCatalogAuth = typeof McpConnectorCatalogAuth.Type;

export const McpConnectorCatalogTransport = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("remote-http"),
    url: TrimmedNonEmptyString.check(Schema.isMaxLength(2048)),
  }).annotate({ parseOptions: { onExcessProperty: "error" } }),
  Schema.Struct({
    kind: Schema.Literal("stdio"),
    command: Schema.Literals(["npx", "uvx"]),
    args: Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(512))).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(32),
    ),
  }).annotate({ parseOptions: { onExcessProperty: "error" } }),
]);
export type McpConnectorCatalogTransport = typeof McpConnectorCatalogTransport.Type;

export const McpConnectorCatalogEntry = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(64), Schema.isPattern(/^[a-z][a-z0-9_]*$/u)),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(60)),
  category: McpConnectorCatalogCategory,
  description: TrimmedNonEmptyString.check(Schema.isMaxLength(240)),
  docsUrl: TrimmedNonEmptyString.check(Schema.isMaxLength(2048)),
  transport: McpConnectorCatalogTransport,
  auth: McpConnectorCatalogAuth,
  tags: Schema.optional(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(32))).check(Schema.isMaxLength(12)),
  ),
  /** True when the entry is included in the legacy hosted 1-click preset shelf. */
  featured: Schema.optional(Schema.Boolean),
}).annotate({ parseOptions: { onExcessProperty: "error" } });
export type McpConnectorCatalogEntry = typeof McpConnectorCatalogEntry.Type;

export const McpConnectorCatalogDocument = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  generatedAt: IsoDateTime,
  connectors: Schema.Array(McpConnectorCatalogEntry).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(500),
  ),
}).annotate({ parseOptions: { onExcessProperty: "error" } });
export type McpConnectorCatalogDocument = typeof McpConnectorCatalogDocument.Type;

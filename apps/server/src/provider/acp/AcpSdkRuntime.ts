// FILE: AcpSdkRuntime.ts
// Purpose: Narrow re-export of the `@agentclientprotocol/sdk` runtime bindings
// used by AcpSessionRuntime so the lazy chunk tree-shakes unused agent-side APIs.
// Layer: Provider ACP runtime helper

export { client, methods, ndJsonStream, RequestError } from "@agentclientprotocol/sdk";

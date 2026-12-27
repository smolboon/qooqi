import { lazyModule } from "../../lazyModule.ts";

export type AcpSdkModule = typeof import("./AcpSdkRuntime.ts");

/** Lazy import: an eager SDK import costs ~32ms on every server boot and is only needed once a session spawns. */
export const loadAcpSdk: () => Promise<AcpSdkModule> = lazyModule(
  () => import("./AcpSdkRuntime.ts"),
);

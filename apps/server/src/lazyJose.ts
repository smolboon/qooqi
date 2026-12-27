import { lazyModule } from "./lazyModule.ts";

export type JoseModule = typeof import("./joseRuntime.ts");

export const loadJose: () => Promise<JoseModule> = lazyModule(() => import("./joseRuntime.ts"));

export function decodeJwtPayloadUnsafe(jwt: string): Record<string, unknown> {
  if (typeof jwt !== "string") {
    throw new TypeError("JWTs must use Compact JWS serialization, JWT must be a string");
  }
  const parts = jwt.split(".");
  if (parts.length !== 3 || !parts[1]) {
    throw new Error("Invalid JWT");
  }
  const decoded: unknown = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) {
    throw new Error("Invalid JWT Claims Set");
  }
  return decoded as Record<string, unknown>;
}

import { createHash, timingSafeEqual } from "node:crypto";

import {
  DpopProofWithCredentialClaims,
  DPOP_JWT_TYP,
  HOST_CONNECT_SCOPE,
  JWT_CLOCK_TOLERANCE_SECONDS,
  SessionCredentialClaims,
  SESSION_CREDENTIAL_JWT_TYP,
  SESSION_CREDENTIAL_MAX_AGE_SECONDS,
  QOOQI_SESSION_AUDIENCE,
  type DevicePublicKeyJwk,
} from "@qooqi/contracts";
import { Schema } from "effect";
import type { JWK } from "jose";

import { loadJose } from "../lazyJose";
import type { HostIdentity } from "../hostIdentity";
import { JwtReplayCache } from "./replayCache";

const DpopHeaderJwkSchema = Schema.Union([
  Schema.Struct({
    kty: Schema.Literal("OKP"),
    crv: Schema.Literal("Ed25519"),
    x: Schema.String,
  }),
  Schema.Struct({
    kty: Schema.Literal("EC"),
    crv: Schema.Literal("P-256"),
    x: Schema.String,
    y: Schema.String,
  }),
]);

const decodeSessionCredentialClaims = Schema.decodeUnknownSync(SessionCredentialClaims);
const decodeDpopHeaderJwk = Schema.decodeUnknownSync(DpopHeaderJwkSchema);
const decodeDpopProofWithCredentialClaims = Schema.decodeUnknownSync(DpopProofWithCredentialClaims);

const MAX_CACHED_HOST_SPKI_KEYS = 64;
const hostSpkiKeyCache = new Map<string, Promise<CryptoKey>>();

function getCachedHostSpkiKey(
  publicKeyPem: string,
  importSPKI: Awaited<ReturnType<typeof loadJose>>["importSPKI"],
): Promise<CryptoKey> {
  const cached = hostSpkiKeyCache.get(publicKeyPem);
  if (cached !== undefined) {
    return cached;
  }
  const imported = (importSPKI(publicKeyPem, "EdDSA") as Promise<CryptoKey>).catch((cause) => {
    if (hostSpkiKeyCache.get(publicKeyPem) === imported) {
      hostSpkiKeyCache.delete(publicKeyPem);
    }
    throw cause;
  });
  if (hostSpkiKeyCache.size >= MAX_CACHED_HOST_SPKI_KEYS) {
    const oldestKey = hostSpkiKeyCache.keys().next().value;
    if (oldestKey !== undefined) {
      hostSpkiKeyCache.delete(oldestKey);
    }
  }
  hostSpkiKeyCache.set(publicKeyPem, imported);
  return imported;
}

function timingSafeEqualAscii(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, "utf8");
  const rightBuf = Buffer.from(right, "utf8");
  return leftBuf.length === rightBuf.length && timingSafeEqual(leftBuf, rightBuf);
}

export interface VerifiedSessionCredential {
  readonly trustGeneration: number;
  readonly userId: string;
  readonly deviceJkt: string;
  readonly expiresAtSeconds: number;
}

export async function verifySessionCredential(input: {
  readonly credential: string;
  readonly dpop: string;
  readonly identity: HostIdentity;
  readonly environmentId: string;
  readonly keyGeneration: number;
  readonly expectedHtu: string;
  readonly expectedHtm: string;
  readonly replayCache?: JwtReplayCache;
  readonly nowSeconds?: number;
}): Promise<VerifiedSessionCredential> {
  const { calculateJwkThumbprint, importJWK, importSPKI, jwtVerify } = await loadJose();
  const verifiedCredential = await jwtVerify(
    input.credential,
    await getCachedHostSpkiKey(input.identity.publicKeyPem, importSPKI),
    {
      algorithms: ["EdDSA"],
      audience: QOOQI_SESSION_AUDIENCE,
      issuer: `qooqi-host:${input.environmentId}`,
      typ: SESSION_CREDENTIAL_JWT_TYP,
      clockTolerance: JWT_CLOCK_TOLERANCE_SECONDS,
    },
  );
  const credential = decodeSessionCredentialClaims(verifiedCredential.payload);
  if (
    credential.exp <= credential.iat ||
    credential.exp - credential.iat > SESSION_CREDENTIAL_MAX_AGE_SECONDS ||
    credential.keyGeneration !== input.keyGeneration ||
    credential.scope[0] !== HOST_CONNECT_SCOPE
  ) {
    throw new Error("session credential claims are invalid");
  }

  const firstDot = input.dpop.indexOf(".");
  const headerPart = firstDot > 0 ? input.dpop.slice(0, firstDot) : "";
  if (!headerPart) throw new Error("DPoP proof is not a compact JWT");
  const header = JSON.parse(Buffer.from(headerPart, "base64url").toString("utf8")) as {
    alg?: unknown;
    typ?: unknown;
    jwk?: unknown;
  };
  const jwk = decodeDpopHeaderJwk(header.jwk) as DevicePublicKeyJwk;
  const algorithm = jwk.kty === "EC" ? "ES256" : "EdDSA";
  if (header.typ !== DPOP_JWT_TYP || header.alg !== algorithm) {
    throw new Error("DPoP protected header is invalid");
  }
  const jkt = await calculateJwkThumbprint(jwk as JWK, "sha256");
  if (!timingSafeEqualAscii(jkt, credential.cnf.jkt)) {
    throw new Error("DPoP key does not match credential cnf.jkt");
  }
  const verifiedDpop = await jwtVerify(
    input.dpop,
    (await importJWK(jwk as JWK, algorithm)) as CryptoKey,
    { algorithms: [algorithm], typ: DPOP_JWT_TYP },
  );
  const dpop = decodeDpopProofWithCredentialClaims(verifiedDpop.payload);
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1_000);
  const expectedAth = createHash("sha256").update(input.credential).digest("base64url");
  if (
    dpop.htu !== input.expectedHtu ||
    dpop.htm !== input.expectedHtm ||
    Math.abs(now - dpop.iat) > JWT_CLOCK_TOLERANCE_SECONDS ||
    !timingSafeEqualAscii(dpop.ath, expectedAth)
  ) {
    throw new Error("DPoP claims are invalid");
  }
  input.replayCache?.consume(dpop.jti, now + JWT_CLOCK_TOLERANCE_SECONDS, now);
  return {
    trustGeneration: credential.trustGeneration,
    userId: credential.sub,
    deviceJkt: credential.cnf.jkt,
    expiresAtSeconds: credential.exp,
  };
}

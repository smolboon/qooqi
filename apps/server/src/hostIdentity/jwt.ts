import { randomUUID } from "node:crypto";

import {
  HOST_LINK_JWT_TYP,
  HOST_LINK_MAX_AGE_SECONDS,
  HOST_PROOF_JWT_TYP,
  HOST_PROOF_MAX_AGE_SECONDS,
  type AccountHostPlatform,
} from "@qooqi/contracts";
import { loadJose } from "../lazyJose";
import type { HostIdentity } from "./store";

const cachedSigningKeys = new WeakMap<
  HostIdentity,
  { readonly pem: string; readonly key: Promise<CryptoKey> }
>();

function signingKey(identity: HostIdentity): Promise<CryptoKey> {
  const cached = cachedSigningKeys.get(identity);
  if (cached !== undefined && cached.pem === identity.privateKeyPem) {
    return cached.key;
  }
  const pem = identity.privateKeyPem;
  const key = loadJose().then(({ importPKCS8 }) => importPKCS8(pem, "EdDSA"));
  const entry = { pem, key };
  cachedSigningKeys.set(identity, entry);
  void key.catch(() => {
    if (cachedSigningKeys.get(identity) === entry) {
      cachedSigningKeys.delete(identity);
    }
  });
  return key;
}

function hostIssuer(environmentId: string): string {
  return `qooqi-host:${environmentId}`;
}

export async function mintHostLinkProof(input: {
  readonly identity: HostIdentity;
  readonly apiIssuer: string;
  readonly environmentId: string;
  readonly challengeId: string;
  readonly nonce: string;
  readonly name: string;
  readonly platform: AccountHostPlatform;
  readonly appVersion?: string;
  readonly nowSeconds?: number;
}): Promise<string> {
  const { SignJWT } = await loadJose();
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1_000);
  return new SignJWT({
    challengeId: input.challengeId,
    nonce: input.nonce,
    publicKeyJwk: input.identity.publicKeyJwk,
    name: input.name,
    platform: input.platform,
    ...(input.appVersion ? { appVersion: input.appVersion } : {}),
  })
    .setProtectedHeader({ alg: "EdDSA", typ: HOST_LINK_JWT_TYP })
    .setIssuer(hostIssuer(input.environmentId))
    .setSubject(input.environmentId)
    .setAudience(input.apiIssuer)
    .setIssuedAt(now)
    .setExpirationTime(now + HOST_LINK_MAX_AGE_SECONDS)
    .setJti(randomUUID())
    .sign(await signingKey(input.identity));
}

export async function mintHostProof(input: {
  readonly identity: HostIdentity;
  readonly apiIssuer: string;
  readonly environmentId: string;
  readonly hostId: string;
  readonly keyGeneration: number;
  readonly nowSeconds?: number;
}): Promise<string> {
  // The clock is read after the key import, which can queue behind a busy thread pool.
  const [{ SignJWT }, key] = await Promise.all([loadJose(), signingKey(input.identity)]);
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1_000);
  return new SignJWT({ keyGeneration: input.keyGeneration })
    .setProtectedHeader({ alg: "EdDSA", typ: HOST_PROOF_JWT_TYP })
    .setIssuer(hostIssuer(input.environmentId))
    .setSubject(input.hostId)
    .setAudience(input.apiIssuer)
    .setIssuedAt(now)
    .setExpirationTime(now + HOST_PROOF_MAX_AGE_SECONDS)
    .setJti(randomUUID())
    .sign(key);
}

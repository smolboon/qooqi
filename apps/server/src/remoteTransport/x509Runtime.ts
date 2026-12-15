// FILE: x509Runtime.ts
// Purpose: Narrow lazy chunk for `@peculiar/x509` so Rolldown can tree-shake
// unused certificate/CSR/CRL/PFX builders while still loading reflect-metadata first.
// Layer: Server remote transport

import "reflect-metadata";

export {
  AuthorityKeyIdentifierExtension,
  BasicConstraintsExtension,
  cryptoProvider,
  ExtendedKeyUsage,
  ExtendedKeyUsageExtension,
  KeyUsageFlags,
  KeyUsagesExtension,
  SubjectAlternativeNameExtension,
  SubjectKeyIdentifierExtension,
  X509Certificate,
  X509CertificateGenerator,
} from "@peculiar/x509";

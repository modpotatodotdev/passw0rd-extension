// ============================================================
// Crypto v1 (legacy) — decrypt only, for migration to v2.
// ============================================================
// v1 derived a key per entry with PBKDF2-HMAC-SHA256 (600,000 iterations) from the
// master password (no normalization) and a random 128-bit per-entry salt, then used
// AES-256-GCM with a random 96-bit IV. There is intentionally no v1 encrypt path.

import { fromBase64 } from "./encoding";

export const V1_PBKDF2_ITERATIONS = 600_000;

export interface LegacyPayload {
  ciphertext: string;
  iv: string;
  salt: string;
}

async function legacyKey(masterPassword: string, salt: Uint8Array): Promise<CryptoKey> {
  const subtle = globalThis.crypto.subtle;
  const material = await subtle.importKey("raw", new TextEncoder().encode(masterPassword), "PBKDF2", false, ["deriveKey"]);
  return subtle.deriveKey(
    { name: "PBKDF2", salt: salt as BufferSource, iterations: V1_PBKDF2_ITERATIONS, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"],
  );
}

/** Decrypts one v1 entry. Throws when the password is wrong or the data is corrupt. */
export async function decryptLegacyV1<T = Record<string, unknown>>(
  payload: LegacyPayload,
  masterPassword: string,
): Promise<T> {
  const key = await legacyKey(masterPassword, fromBase64(payload.salt));
  const pt = await globalThis.crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64(payload.iv) as BufferSource },
    key,
    fromBase64(payload.ciphertext) as BufferSource,
  );
  return JSON.parse(new TextDecoder().decode(pt)) as T;
}

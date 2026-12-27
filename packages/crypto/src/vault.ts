// ============================================================
// passw0rd — Crypto v2
// ============================================================
//
//   vault_key = Argon2id(NFKC(master password), account kdf salt, m=64 MiB, t=3, p=1) -> 32 bytes
//   vault_tag = HKDF-SHA256(vault_key, salt="",         info="passw0rd vault tag")[..16]
//   enc_key   = HKDF-SHA256(vault_key, salt=vault_salt, info="passw0rd entry encryption") -> AES-256-GCM
//
// Each entry is AES-256-GCM with a random 96-bit IV, no per-entry KDF, and the vault tag
// plus the entry id bound in as additional authenticated data, so the server cannot move
// ciphertext between entries or vaults without detection.
//
// The Argon2id salt is per account (it has to be known before the tag can be computed);
// the per-vault random salt feeds HKDF for the entry key and is stored with the vault.
// The server sees only the tag, never a key and never anything derived from the
// password by a fast hash.
// ============================================================

import { argon2id } from "hash-wasm";
import { concatBytes, fromBase64, fromHex, randomBytes, toBase64, toHex } from "./encoding";

export interface KdfParams {
  /** Memory in KiB. */
  m: number;
  /** Iterations. */
  t: number;
  /** Parallelism (lanes). */
  p: number;
}

/** 64 MiB, 3 passes, 1 lane. Lowered per account only if a device benchmark requires it. */
export const DEFAULT_KDF_PARAMS: KdfParams = { m: 65536, t: 3, p: 1 };

export const VAULT_KEY_BYTES = 32;
export const KDF_SALT_BYTES = 16;
export const VAULT_SALT_BYTES = 16;
export const VAULT_TAG_BYTES = 16;
export const IV_BYTES = 12;
export const MIN_MASTER_PASSWORD_LENGTH = 12;

const enc = new TextEncoder();
const INFO_TAG = enc.encode("passw0rd vault tag");
const INFO_ENC = enc.encode("passw0rd entry encryption");
const AAD_ENTRY = enc.encode("passw0rd:v2:entry\0");
const AAD_CHECK = enc.encode("passw0rd:v2:keycheck\0");
const KEY_CHECK_PLAINTEXT = enc.encode("passw0rd vault key check v2");

function subtle(): SubtleCrypto {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new Error("Web Crypto API is not available in this environment");
  return s;
}

export function generateKdfSalt(): Uint8Array<ArrayBuffer> {
  return randomBytes(KDF_SALT_BYTES);
}

export function generateVaultSalt(): Uint8Array<ArrayBuffer> {
  return randomBytes(VAULT_SALT_BYTES);
}

/** 128 random bits as 32 lowercase hex chars; client-chosen so it can be bound into the AAD. */
export function generateEntryId(): string {
  return toHex(randomBytes(16));
}

/**
 * Runs Argon2id (WASM) over the normalized master password.
 *
 * Unicode NFKC normalization means the same typed password unlocks on every platform
 * regardless of how its keyboard composes accented or full-width characters.
 */
export async function deriveVaultKey(
  masterPassword: string,
  kdfSalt: Uint8Array,
  params: KdfParams = DEFAULT_KDF_PARAMS,
): Promise<Uint8Array<ArrayBuffer>> {
  assertParams(params);
  const out = await argon2id({
    password: masterPassword.normalize("NFKC"),
    salt: kdfSalt,
    parallelism: params.p,
    iterations: params.t,
    memorySize: params.m,
    hashLength: VAULT_KEY_BYTES,
    outputType: "binary",
  });
  return new Uint8Array(out);
}

function assertParams(p: KdfParams): void {
  const ok =
    Number.isInteger(p.m) && Number.isInteger(p.t) && Number.isInteger(p.p) &&
    p.m >= 8 * p.p && p.m <= 1024 * 1024 && p.t >= 1 && p.t <= 20 && p.p >= 1 && p.p <= 8;
  if (!ok) throw new Error("Invalid key derivation parameters");
}

/** Everything that can be derived before the vault's own salt is known. */
export interface VaultRoot {
  /** 16-byte vault tag. */
  tag: Uint8Array<ArrayBuffer>;
  /** Tag as 32 lowercase hex chars; the server-side vault id. */
  tagHex: string;
  /** Non-extractable HKDF key holding the vault key. */
  key: CryptoKey;
  /** Set to be able to call `exportKeys` on the vault this opens. */
  exportable?: boolean;
}

/** Builds the root from a raw vault key and wipes the bytes. */
export async function rootFromVaultKey(vaultKey: Uint8Array<ArrayBuffer>): Promise<VaultRoot> {
  const key = await subtle().importKey("raw", vaultKey, "HKDF", false, ["deriveBits", "deriveKey"]);
  vaultKey.fill(0);
  const tagBits = await subtle().deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: INFO_TAG },
    key,
    VAULT_TAG_BYTES * 8,
  );
  const tag = new Uint8Array(tagBits);
  return { tag, tagHex: toHex(tag), key };
}

/** Master password -> vault root (one Argon2id run). */
export async function unlockRoot(
  masterPassword: string,
  kdfSalt: Uint8Array,
  params: KdfParams = DEFAULT_KDF_PARAMS,
): Promise<VaultRoot> {
  return rootFromVaultKey(await deriveVaultKey(masterPassword, kdfSalt, params));
}

/** The keys needed to read and write one vault. */
export interface VaultKeys {
  tag: Uint8Array<ArrayBuffer>;
  tagHex: string;
  /** AES-256-GCM key. Non-extractable unless the root said otherwise. */
  encKey: CryptoKey;
}

/** The keys of an open vault in a form that fits in memory-only storage. As secret as its entries. */
export interface ExportedKeys {
  tag: string;
  key: string;
}

export async function openVault(root: VaultRoot, vaultSalt: Uint8Array): Promise<VaultKeys> {
  if (vaultSalt.length !== VAULT_SALT_BYTES) throw new Error("Invalid vault salt");
  const encKey = await subtle().deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: vaultSalt as BufferSource, info: INFO_ENC },
    root.key,
    { name: "AES-GCM", length: 256 },
    root.exportable === true,
    ["encrypt", "decrypt"],
  );
  return { tag: root.tag, tagHex: root.tagHex, encKey };
}

/** Throws unless the vault was opened from an exportable root. */
export async function exportKeys(keys: VaultKeys): Promise<ExportedKeys> {
  const raw = new Uint8Array(await subtle().exportKey("raw", keys.encKey));
  const key = toBase64(raw);
  raw.fill(0);
  return { tag: keys.tagHex, key };
}

export async function importKeys(saved: ExportedKeys): Promise<VaultKeys> {
  const raw = fromBase64(saved.key);
  if (raw.length !== 32) throw new Error("Invalid vault key");
  const encKey = await subtle().importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
  raw.fill(0);
  return { tag: fromHex(saved.tag), tagHex: saved.tag, encKey };
}

export interface SealedBlob {
  /** base64(ciphertext || 16-byte GCM tag) */
  ciphertext: string;
  /** base64(96-bit IV) */
  iv: string;
}

async function seal(key: CryptoKey, plaintext: Uint8Array, aad: Uint8Array): Promise<{ iv: Uint8Array; ct: Uint8Array }> {
  const iv = randomBytes(IV_BYTES);
  const ct = await subtle().encrypt(
    { name: "AES-GCM", iv, additionalData: aad as BufferSource },
    key,
    plaintext as BufferSource,
  );
  return { iv, ct: new Uint8Array(ct) };
}

async function open(key: CryptoKey, iv: Uint8Array, ct: Uint8Array, aad: Uint8Array): Promise<Uint8Array> {
  const pt = await subtle().decrypt(
    { name: "AES-GCM", iv: iv as BufferSource, additionalData: aad as BufferSource },
    key,
    ct as BufferSource,
  );
  return new Uint8Array(pt);
}

function entryAad(tag: Uint8Array, entryId: string): Uint8Array {
  return concatBytes(AAD_ENTRY, tag, enc.encode(entryId));
}

export async function encryptEntry(keys: VaultKeys, entryId: string, entry: unknown): Promise<SealedBlob> {
  const { iv, ct } = await seal(keys.encKey, enc.encode(JSON.stringify(entry)), entryAad(keys.tag, entryId));
  return { ciphertext: toBase64(ct), iv: toBase64(iv) };
}

export async function decryptEntry<T = Record<string, unknown>>(
  keys: VaultKeys,
  entryId: string,
  blob: SealedBlob,
): Promise<T> {
  const pt = await open(keys.encKey, fromBase64(blob.iv), fromBase64(blob.ciphertext), entryAad(keys.tag, entryId));
  return JSON.parse(new TextDecoder().decode(pt)) as T;
}

/** base64(iv || ciphertext) of a constant; proves the derived key matches the stored vault. */
export async function makeKeyCheck(keys: VaultKeys): Promise<string> {
  const { iv, ct } = await seal(keys.encKey, KEY_CHECK_PLAINTEXT, concatBytes(AAD_CHECK, keys.tag));
  return toBase64(concatBytes(iv, ct));
}

export async function verifyKeyCheck(keys: VaultKeys, keyCheck: string): Promise<boolean> {
  try {
    const raw = fromBase64(keyCheck);
    if (raw.length <= IV_BYTES) return false;
    const pt = await open(keys.encKey, raw.slice(0, IV_BYTES), raw.slice(IV_BYTES), concatBytes(AAD_CHECK, keys.tag));
    return new TextDecoder().decode(pt) === new TextDecoder().decode(KEY_CHECK_PLAINTEXT);
  } catch {
    return false;
  }
}

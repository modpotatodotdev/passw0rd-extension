import { describe, expect, it } from "vitest";
import vectors from "./vectors.json";
import {
  DEFAULT_KDF_PARAMS,
  decryptEntry,
  decryptLegacyV1,
  deriveVaultKey,
  encryptEntry,
  fromBase64,
  fromHex,
  generateEntryId,
  generatePassword,
  makeKeyCheck,
  openVault,
  rootFromVaultKey,
  toBase64,
  toHex,
  unlockRoot,
  verifyKeyCheck,
} from "../src/index";

type Vector = (typeof vectors)["small"];

/** Reimplementation of the v1 encrypt path, test-only (the package ships no v1 encrypt). */
async function encryptV1(plaintext: string, password: string) {
  const subtle = crypto.subtle;
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const material = await subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]);
  const key = await subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: 600_000, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );
  const ct = await subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(plaintext));
  return { ciphertext: toBase64(ct), iv: toBase64(iv), salt: toBase64(salt) };
}

describe("Argon2id vault key (known answers from an independent implementation)", () => {
  for (const name of ["small", "unicode-nfkc"] as const) {
    it(`derives the expected vault key, tag and entry key: ${name}`, async () => {
      const v: Vector = vectors[name];
      const key = await deriveVaultKey(v.password, fromBase64(v.salt), { m: v.m, t: v.t, p: v.p });
      expect(toHex(key)).toBe(v.vaultKey);
      const root = await rootFromVaultKey(key);
      expect(root.tagHex).toBe(v.tag);
      expect(key.every((b) => b === 0)).toBe(true); // raw key bytes are wiped
    });
  }

  it("derives the production parameters (m=64 MiB, t=3, p=1) correctly", async () => {
    const v = vectors.prod;
    expect(DEFAULT_KDF_PARAMS).toEqual({ m: 65536, t: 3, p: 1 });
    expect({ m: v.m, t: v.t, p: v.p }).toEqual(DEFAULT_KDF_PARAMS);
    const t0 = performance.now();
    const root = await unlockRoot(v.password, fromBase64(v.salt));
    const ms = performance.now() - t0;
    expect(root.tagHex).toBe(v.tag);
    console.log(`Argon2id m=64MiB t=3 p=1 took ${ms.toFixed(0)} ms in Node (hash-wasm)`);
  }, 60_000);

  it("normalizes the password with NFKC", async () => {
    const v = vectors["unicode-nfkc"];
    const decomposed = v.password.normalize("NFD");
    const a = await deriveVaultKey(v.password, fromBase64(v.salt), { m: v.m, t: v.t, p: v.p });
    const b = await deriveVaultKey(decomposed, fromBase64(v.salt), { m: v.m, t: v.t, p: v.p });
    expect(toHex(a)).toBe(toHex(b));
    expect(toHex(a)).toBe(v.vaultKey);
  });

  it("rejects absurd parameters instead of exhausting memory", async () => {
    const salt = new Uint8Array(16);
    await expect(deriveVaultKey("x", salt, { m: 4, t: 1, p: 1 })).rejects.toThrow();
    await expect(deriveVaultKey("x", salt, { m: 64 * 1024 * 1024, t: 1, p: 1 })).rejects.toThrow();
    await expect(deriveVaultKey("x", salt, { m: 64, t: 0, p: 1 })).rejects.toThrow();
  });
});

describe("vault tag", () => {
  it("is HKDF(vault_key, 'passw0rd vault tag') truncated to 16 bytes", async () => {
    const v = vectors.small;
    const root = await rootFromVaultKey(fromHex(v.vaultKey));
    expect(root.tag.length).toBe(16);
    expect(root.tagHex).toHaveLength(32);
    expect(root.tagHex).toBe(v.tag);
  });

  it("depends on the password and on the account salt, and is stable", async () => {
    const p = { m: 64, t: 1, p: 1 };
    const salt = new Uint8Array(16).fill(1);
    const a1 = await unlockRoot("first master password", salt, p);
    const a2 = await unlockRoot("first master password", salt, p);
    const b = await unlockRoot("second master password", salt, p);
    const c = await unlockRoot("first master password", new Uint8Array(16).fill(2), p);
    expect(a1.tagHex).toBe(a2.tagHex);
    expect(new Set([a1.tagHex, b.tagHex, c.tagHex]).size).toBe(3);
  });

  it("is not derived from a fast hash of the password", async () => {
    const pw = "correct horse battery staple";
    const sha = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(pw)));
    const root = await unlockRoot(pw, fromBase64(vectors.small.salt), { m: 64, t: 2, p: 1 });
    expect(toHex(sha).startsWith(root.tagHex)).toBe(false);
  });
});

describe("entry encryption", () => {
  it("decrypts the independent implementation's ciphertext (AES-256-GCM, AAD = tag + id)", async () => {
    const v = vectors.small;
    const root = await rootFromVaultKey(fromHex(v.vaultKey));
    const keys = await openVault(root, fromBase64(v.vaultSalt));
    const entry = await decryptEntry(keys, v.entryId, { ciphertext: v.ciphertext, iv: v.iv });
    expect(entry).toEqual(JSON.parse(v.plaintext));
  });

  it("verifies the independent implementation's key check, and rejects a wrong key", async () => {
    const v = vectors.small;
    const keys = await openVault(await rootFromVaultKey(fromHex(v.vaultKey)), fromBase64(v.vaultSalt));
    expect(await verifyKeyCheck(keys, v.keyCheck)).toBe(true);
    const other = await openVault(await rootFromVaultKey(fromHex(vectors["unicode-nfkc"].vaultKey)), fromBase64(v.vaultSalt));
    expect(await verifyKeyCheck(other, v.keyCheck)).toBe(false);
    const wrongSalt = await openVault(await rootFromVaultKey(fromHex(v.vaultKey)), new Uint8Array(16));
    expect(await verifyKeyCheck(wrongSalt, v.keyCheck)).toBe(false);
    expect(await verifyKeyCheck(keys, "AAAA")).toBe(false);
  });

  it("round-trips with fresh random IVs", async () => {
    const v = vectors.small;
    const keys = await openVault(await rootFromVaultKey(fromHex(v.vaultKey)), fromBase64(v.vaultSalt));
    const id = generateEntryId();
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    const entry = { title: "Bank", password: "pä$$wörd ✓" };
    const a = await encryptEntry(keys, id, entry);
    const b = await encryptEntry(keys, id, entry);
    expect(a.iv).not.toBe(b.iv);
    expect(a.ciphertext).not.toBe(b.ciphertext);
    expect(fromBase64(a.iv)).toHaveLength(12);
    expect(await decryptEntry(keys, id, a)).toEqual(entry);
    expect(fromBase64(a.ciphertext).length).toBe(new TextEncoder().encode(JSON.stringify(entry)).length + 16);
  });

  it("binds ciphertext to its entry id and its vault", async () => {
    const v = vectors.small;
    const keys = await openVault(await rootFromVaultKey(fromHex(v.vaultKey)), fromBase64(v.vaultSalt));
    const blob = await encryptEntry(keys, "a".repeat(32), { title: "x" });
    await expect(decryptEntry(keys, "b".repeat(32), blob)).rejects.toThrow();
    // Same key material, different tag in the AAD.
    await expect(decryptEntry({ ...keys, tag: new Uint8Array(16) }, "a".repeat(32), blob)).rejects.toThrow();
    // Tampering is detected.
    const bytes = fromBase64(blob.ciphertext);
    bytes[0]! ^= 1;
    await expect(decryptEntry(keys, "a".repeat(32), { ...blob, ciphertext: toBase64(bytes) })).rejects.toThrow();
  });

  it("a key check created locally verifies, and differs per call", async () => {
    const v = vectors.small;
    const keys = await openVault(await rootFromVaultKey(fromHex(v.vaultKey)), fromBase64(v.vaultSalt));
    const c1 = await makeKeyCheck(keys);
    const c2 = await makeKeyCheck(keys);
    expect(c1).not.toBe(c2);
    expect(await verifyKeyCheck(keys, c1)).toBe(true);
  });
});

describe("legacy v1 decrypt (migration only)", () => {
  it("decrypts a PBKDF2-600k entry produced by an independent implementation", async () => {
    const v = vectors.v1;
    const entry = await decryptLegacyV1({ ciphertext: v.ciphertext, iv: v.iv, salt: v.salt }, v.password);
    expect(entry).toEqual(JSON.parse(v.plaintext));
  }, 30_000);

  it("fails with the wrong password", async () => {
    const v = vectors.v1;
    await expect(decryptLegacyV1({ ciphertext: v.ciphertext, iv: v.iv, salt: v.salt }, "wrong password")).rejects.toThrow();
  }, 30_000);

  it("decrypts what the old app's own encrypt path produced", async () => {
    const blob = await encryptV1(JSON.stringify({ title: "Old" }), "pw pw pw pw pw");
    expect(await decryptLegacyV1(blob, "pw pw pw pw pw")).toEqual({ title: "Old" });
  }, 30_000);
});

describe("generatePassword", () => {
  it("honours length and character classes", () => {
    const p = generatePassword(40, { symbols: false, numbers: false, uppercase: false });
    expect(p).toMatch(/^[a-z]{40}$/);
    expect(generatePassword()).toHaveLength(20);
  });
});

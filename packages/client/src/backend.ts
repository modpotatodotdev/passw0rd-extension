// Storage backends for vault data: the passw0rd server, or this device only (local mode).

import { DEFAULT_KDF_PARAMS, fromBase64, generateKdfSalt, toBase64, type KdfParams } from "@passw0rd/crypto";
import type { LegacyEntry, StoredEntry, VaultResponse } from "@passw0rd/types";
import { ApiClient, ApiError } from "./api";
import { checkRevision } from "./revision";

export type BlobEntry = Pick<StoredEntry, "id" | "ciphertext" | "iv">;

export interface VaultBackend {
  readonly kind: "remote" | "local";
  getKdf(): Promise<{ salt: Uint8Array; params: KdfParams }>;
  listVaults(): Promise<{ tags: string[]; legacyCount: number }>;
  getVault(tag: string): Promise<VaultResponse | null>;
  createVault(tag: string, salt: string, keyCheck: string): Promise<void>;
  deleteVault(tag: string): Promise<void>;
  addEntries(tag: string, entries: BlobEntry[]): Promise<void>;
  updateEntry(tag: string, id: string, blob: Pick<BlobEntry, "ciphertext" | "iv">, revision: string): Promise<void>;
  deleteEntry(tag: string, id: string, revision: string): Promise<void>;
  listLegacy(): Promise<LegacyEntry[]>;
  /** Atomically stores v2 entries and removes the v1 rows they replace. */
  migrate(tag: string, entries: BlobEntry[], deleteLegacyIds: string[]): Promise<void>;
  deleteLegacy(id: string): Promise<void>;
}

export const BATCH_SIZE = 200;

function chunks<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

export class RemoteBackend implements VaultBackend {
  declare private readonly api: ApiClient;
  constructor(api: ApiClient) {
    this.api = api;
  }
  readonly kind = "remote" as const;

  async getKdf() {
    const k = await this.api.kdf();
    return { salt: fromBase64(k.salt), params: { m: k.m, t: k.t, p: k.p } };
  }
  async listVaults() {
    const l = await this.api.listVaults();
    return { tags: l.vaults.map((v) => v.tag), legacyCount: l.legacyCount };
  }
  async getVault(tag: string) {
    try {
      return await this.api.getVault(tag);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return null;
      throw e;
    }
  }
  async createVault(tag: string, salt: string, keyCheck: string) {
    await this.api.createVault(tag, salt, keyCheck);
  }
  async deleteVault(tag: string) {
    await this.api.deleteVault(tag);
  }
  async addEntries(tag: string, entries: BlobEntry[]) {
    if (entries.length === 1) {
      await this.api.createEntry(tag, entries[0]!);
      return;
    }
    for (const batch of chunks(entries, BATCH_SIZE)) await this.api.createEntries(tag, batch);
  }
  async updateEntry(tag: string, id: string, blob: Pick<BlobEntry, "ciphertext" | "iv">, revision: string) {
    await this.api.updateEntry(tag, id, blob, revision);
  }
  async deleteEntry(tag: string, id: string, revision: string) {
    await this.api.deleteEntry(tag, id, revision);
  }
  async listLegacy() {
    return (await this.api.legacyEntries()).entries;
  }
  async migrate(tag: string, entries: BlobEntry[], deleteLegacyIds: string[]) {
    await this.api.migrateLegacy(tag, entries, deleteLegacyIds);
  }
  async deleteLegacy(id: string) {
    await this.api.deleteLegacyEntry(id);
  }
}

// ---------------------------------------------------------------------------
// This device only
// ---------------------------------------------------------------------------

/** `localStorage` in the web app, `chrome.storage.local` in the extension, a Map in tests. */
export interface KeyValueStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

export class MemoryStore implements KeyValueStore {
  readonly data = new Map<string, string>();
  async get(key: string) {
    return this.data.get(key) ?? null;
  }
  async set(key: string, value: string) {
    this.data.set(key, value);
  }
  async remove(key: string) {
    this.data.delete(key);
  }
}

export class BrowserStorageStore implements KeyValueStore {
  constructor(private readonly storage: Storage) {}
  async get(key: string) {
    try {
      return this.storage.getItem(key);
    } catch {
      return null;
    }
  }
  async set(key: string, value: string) {
    this.storage.setItem(key, value);
  }
  async remove(key: string) {
    try {
      this.storage.removeItem(key);
    } catch {
      // ignore
    }
  }
}

export const LOCAL_V2_KEY = "passw0rd_local_v2";
/** v1 local-mode entries: `[{ id, encrypted_data, iv, salt, created_at, updated_at }]` */
export const LOCAL_V1_KEY = "passw0rd_local_vault";

interface LocalVault {
  salt: string;
  keyCheck: string;
  createdAt: number;
  entries: Array<{ id: string; ciphertext: string; iv: string; createdAt: number; updatedAt: number }>;
}
interface LocalData {
  kdf: { salt: string; m: number; t: number; p: number };
  vaults: Record<string, LocalVault>;
}
interface LocalV1Entry {
  id: string;
  encrypted_data: string;
  iv: string;
  salt: string;
  created_at?: string;
  updated_at?: string;
}

const nowSecs = () => Math.floor(Date.now() / 1000);

// One JSON value holds every local vault. Serialize the entire read-modify-write
// across same-origin tabs and workers, including first-time salt creation. Without
// Web Locks this can only coordinate clients in the same JS context.
let localWrites = Promise.resolve();
async function exclusive<T>(task: () => Promise<T>): Promise<T> {
  const locks = globalThis.navigator?.locks;
  if (locks) return await locks.request(LOCAL_V2_KEY, task);
  const result = localWrites.then(task);
  localWrites = result.then(() => undefined, () => undefined);
  return result;
}

export class LocalBackend implements VaultBackend {
  declare private readonly store: KeyValueStore;
  constructor(store: KeyValueStore) {
    this.store = store;
  }
  readonly kind = "local" as const;

  private async read(): Promise<LocalData> {
    const raw = await this.store.get(LOCAL_V2_KEY);
    // Never turn malformed storage into an empty vault on the next write.
    if (raw !== null) return JSON.parse(raw) as LocalData;
    return {
      kdf: { salt: toBase64(generateKdfSalt()), ...DEFAULT_KDF_PARAMS },
      vaults: {},
    };
  }
  private async write(d: LocalData) {
    await this.store.set(LOCAL_V2_KEY, JSON.stringify(d));
  }
  private mutate(edit: (d: LocalData) => void) {
    return exclusive(async () => {
      const d = await this.read();
      edit(d);
      await this.write(d);
    });
  }
  private async legacyRaw(): Promise<LocalV1Entry[]> {
    const raw = await this.store.get(LOCAL_V1_KEY);
    if (!raw) return [];
    try {
      const v = JSON.parse(raw);
      return Array.isArray(v) ? (v as LocalV1Entry[]) : [];
    } catch {
      return [];
    }
  }

  async getKdf() {
    return exclusive(async () => {
      const d = await this.read();
      if ((await this.store.get(LOCAL_V2_KEY)) === null) await this.write(d);
      return { salt: fromBase64(d.kdf.salt), params: { m: d.kdf.m, t: d.kdf.t, p: d.kdf.p } };
    });
  }
  async listVaults() {
    const d = await this.read();
    return { tags: Object.keys(d.vaults), legacyCount: (await this.legacyRaw()).length };
  }
  async getVault(tag: string): Promise<VaultResponse | null> {
    const v = (await this.read()).vaults[tag];
    if (!v) return null;
    return {
      vault: { tag, salt: v.salt, keyCheck: v.keyCheck, createdAt: v.createdAt },
      entries: [...v.entries].sort((a, b) => b.updatedAt - a.updatedAt),
      conditionalWrites: true,
      revisionRequired: true,
    };
  }
  async createVault(tag: string, salt: string, keyCheck: string) {
    await this.mutate((d) => {
      if (d.vaults[tag]) throw new ApiError("Vault already exists", 409);
      d.vaults[tag] = { salt, keyCheck, createdAt: nowSecs(), entries: [] };
    });
  }
  async deleteVault(tag: string) {
    await this.mutate((d) => { delete d.vaults[tag]; });
  }
  private requireVault(d: LocalData, tag: string): LocalVault {
    const v = d.vaults[tag];
    if (!v) throw new ApiError("Vault not found", 404);
    return v;
  }
  private append(v: LocalVault, entries: BlobEntry[]) {
    const t = nowSecs();
    for (const e of entries) {
      if (v.entries.some((x) => x.id === e.id)) throw new ApiError("Entry already exists", 409);
      v.entries.push({ id: e.id, ciphertext: e.ciphertext, iv: e.iv, createdAt: t, updatedAt: t });
    }
  }
  async addEntries(tag: string, entries: BlobEntry[]) {
    await this.mutate((d) => this.append(this.requireVault(d, tag), entries));
  }
  async updateEntry(tag: string, id: string, blob: Pick<BlobEntry, "ciphertext" | "iv">, revision: string) {
    await this.mutate((d) => {
      const e = this.requireVault(d, tag).entries.find((x) => x.id === id);
      if (!e) throw new ApiError("Entry not found", 404);
      checkRevision(e.iv, revision);
      if (e.iv === blob.iv) throw new ApiError("An update requires a fresh IV", 400);
      e.ciphertext = blob.ciphertext;
      e.iv = blob.iv;
      e.updatedAt = nowSecs();
    });
  }
  async deleteEntry(tag: string, id: string, revision: string) {
    await this.mutate((d) => {
      const v = this.requireVault(d, tag);
      const index = v.entries.findIndex((x) => x.id === id);
      checkRevision(v.entries[index]?.iv, revision);
      v.entries.splice(index, 1);
    });
  }
  async listLegacy(): Promise<LegacyEntry[]> {
    return (await this.legacyRaw()).map((e) => ({
      id: e.id,
      ciphertext: e.encrypted_data,
      iv: e.iv,
      salt: e.salt,
      createdAt: e.created_at ? Math.floor(Date.parse(e.created_at) / 1000) : 0,
      updatedAt: e.updated_at ? Math.floor(Date.parse(e.updated_at) / 1000) : 0,
    }));
  }
  async migrate(tag: string, entries: BlobEntry[], deleteLegacyIds: string[]) {
    await exclusive(async () => {
      const d = await this.read();
      const legacy = await this.legacyRaw();
      const remaining = legacy.filter((e) => !deleteLegacyIds.includes(e.id));
      if (legacy.length - remaining.length !== deleteLegacyIds.length) {
        throw new ApiError("These entries were already upgraded", 409);
      }
      this.append(this.requireVault(d, tag), entries);
      // v2 data first, then the legacy rows: a crash in between leaves duplicates, never loss.
      await this.write(d);
      await this.writeLegacy(remaining);
    });
  }
  async deleteLegacy(id: string) {
    await exclusive(async () => this.writeLegacy((await this.legacyRaw()).filter((e) => e.id !== id)));
  }
  private async writeLegacy(remaining: LocalV1Entry[]) {
    if (remaining.length > 0) await this.store.set(LOCAL_V1_KEY, JSON.stringify(remaining));
    else await this.store.remove(LOCAL_V1_KEY);
  }
}

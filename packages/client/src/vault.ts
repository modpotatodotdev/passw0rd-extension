// Vault unlock, entry CRUD, v1 -> v2 migration and multi-vault management.
//
// Flow for a master password:
//   1. Argon2id(password, account salt) -> vault key -> tag      (one slow derivation)
//   2. fetch that vault by tag directly; no trial decryption across vaults
//   3. found: verify the key check, decrypt its entries
//      missing: either the user's pre-upgrade (v1) entries decrypt with this password,
//               in which case a vault is created and they are migrated, or the user is
//               asked to confirm that they want a NEW vault (guards against typos).

import {
  decryptEntry,
  decryptLegacyV1,
  encryptEntry,
  exportKeys,
  fromBase64,
  generateEntryId,
  generateVaultSalt,
  importKeys,
  makeKeyCheck,
  openVault,
  toBase64,
  unlockRoot,
  verifyKeyCheck,
  type ExportedKeys,
  type VaultKeys,
  type VaultRoot,
} from "@passw0rd/crypto";
import type { DecryptedEntry, LegacyEntry, StoredEntry } from "@passw0rd/types";
import { ApiError } from "./api";
import type { BlobEntry, VaultBackend } from "./backend";
import { BATCH_SIZE } from "./backend";
import { checkRevision } from "./revision";

export interface VaultItem {
  id: string;
  entry: DecryptedEntry;
  /** Opaque revision to retain with the editor's copy until save or delete. */
  revision: string;
  updatedAt?: number;
}

export interface MigrationReport {
  /** v1 entries re-encrypted under v2 and removed from the v1 store. */
  migrated: number;
  /** v1 entries this password could not decrypt; left untouched. */
  remaining: number;
  /** The upgrade could not be saved. The old entries are untouched and it runs again next time. */
  failed?: boolean;
}

export type UnlockProgress =
  | { phase: "deriving" }
  | { phase: "loading" }
  | { phase: "migrating"; done: number; total: number };

export class VaultIntegrityError extends Error {
  constructor() {
    super("The server returned a vault that does not match your master password.");
    this.name = "VaultIntegrityError";
  }
}

export class OpenVault {
  declare private readonly backend: VaultBackend;
  declare private readonly keys: VaultKeys;

  constructor(backend: VaultBackend, keys: VaultKeys) {
    this.backend = backend;
    this.keys = keys;
  }

  /** Entries that failed authentication (corrupt, tampered or moved). */
  unreadable = 0;
  migration: MigrationReport | null = null;
  private byId = new Map<string, VaultItem>();
  private pending = Promise.resolve();
  private refreshing?: Promise<void>;

  get tag(): string {
    return this.keys.tagHex;
  }

  /** For `resumeVault`. Only when it was opened with `keepKeys`. */
  exportKeys(): Promise<ExportedKeys> {
    return exportKeys(this.keys);
  }

  items(): VaultItem[] {
    return [...this.byId.values()].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  }

  /** @internal */
  putItem(item: VaultItem) {
    this.byId.set(item.id, item);
  }

  // A slow read must never replace a newer successful write. Consecutive refreshes
  // share a read, but a refresh following a queued edit must wait for that edit.
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    this.refreshing = undefined;
    const result = this.pending.then(task);
    this.pending = result.then(() => undefined, () => undefined);
    return result;
  }

  /** Reload and authenticate a complete snapshot without re-entering the master password. */
  refresh(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    const refresh = this.enqueue(async () => {
      const res = await this.backend.getVault(this.tag);
      if (!res) {
        this.byId.clear();
        this.unreadable = 0;
        throw new ApiError("Vault not found", 404);
      }
      if (res.vault.tag !== this.tag || !(await verifyKeyCheck(this.keys, res.vault.keyCheck))) {
        throw new VaultIntegrityError();
      }
      const fresh = await readVault(this.backend, this.keys, res.entries);
      this.byId = fresh.byId;
      this.unreadable = fresh.unreadable;
    }).finally(() => {
      if (this.refreshing === refresh) this.refreshing = undefined;
    });
    this.refreshing = refresh;
    return refresh;
  }

  async add(entry: DecryptedEntry): Promise<VaultItem> {
    return (await this.addMany([entry]))[0]!;
  }

  addMany(entries: DecryptedEntry[]): Promise<VaultItem[]> {
    return this.enqueue(() => this.storeEntries(entries));
  }

  private async storeEntries(entries: DecryptedEntry[]): Promise<VaultItem[]> {
    if (entries.length === 0) return [];
    if (!entries.every(isLogin)) throw new ApiError("Expected a login entry", 400);
    const sealed = await Promise.all(
      entries.map(async (entry) => {
        const id = generateEntryId();
        return { entry, blob: { id, ...(await encryptEntry(this.keys, id, entry)) } };
      }),
    );
    // Batches are atomic on the server; a later batch can still hit the plan limit.
    const now = Math.floor(Date.now() / 1000);
    const added: VaultItem[] = [];
    for (let i = 0; i < sealed.length; i += BATCH_SIZE) {
      const slice = sealed.slice(i, i + BATCH_SIZE);
      await this.backend.addEntries(this.tag, slice.map((s) => s.blob));
      for (const s of slice) {
        const item = { id: s.blob.id, entry: s.entry, revision: s.blob.iv, updatedAt: now };
        this.byId.set(item.id, item);
        added.push(item);
      }
    }
    return added;
  }

  update(id: string, entry: DecryptedEntry, expectedRevision = this.byId.get(id)?.revision): Promise<void> {
    return this.enqueue(async () => {
      const revision = checkRevision(this.byId.get(id)?.revision, expectedRevision);
      if (!isLogin(entry)) throw new ApiError("Expected a login entry", 400);
      const blob = await encryptEntry(this.keys, id, entry);
      await this.backend.updateEntry(this.tag, id, blob, revision);
      this.byId.set(id, { id, entry, revision: blob.iv, updatedAt: Math.floor(Date.now() / 1000) });
    });
  }

  remove(id: string, expectedRevision = this.byId.get(id)?.revision): Promise<void> {
    return this.enqueue(async () => {
      const revision = checkRevision(this.byId.get(id)?.revision, expectedRevision);
      await this.backend.deleteEntry(this.tag, id, revision);
      this.byId.delete(id);
    });
  }

  /** Deletes the whole vault from storage and forgets its keys. */
  destroy(): Promise<void> {
    return this.enqueue(async () => {
      await this.backend.deleteVault(this.tag);
      this.byId.clear();
    });
  }
}

// ---------------------------------------------------------------------------
// Unlock
// ---------------------------------------------------------------------------

export type UnlockPlan =
  /** The vault exists (or v1 data proves this is the user's old password). */
  | { kind: "open"; open: () => Promise<OpenVault> }
  /** Nothing matches this password: creating a new vault needs explicit confirmation. */
  | { kind: "create"; create: () => Promise<OpenVault> }
  | { kind: "already-open"; vault: OpenVault };

/**
 * True when this password opens at least one v1 entry. The old app never checked the
 * master password, so one account can hold entries made under several; judging by a
 * single row would hide all the others behind one typo.
 */
async function probeLegacy(legacy: LegacyEntry[], password: string): Promise<boolean> {
  let found = false;
  let next = 0;
  const worker = async () => {
    while (!found && next < legacy.length) {
      const l = legacy[next++]!;
      try {
        const entry = await decryptLegacyV1<DecryptedEntry>({ ciphertext: l.ciphertext, iv: l.iv, salt: l.salt }, password);
        if (isLogin(entry)) found = true;
      } catch {
        // another password's entry, or damaged
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, legacy.length) }, worker));
  return found;
}

async function decryptAll(
  concurrency: number,
  jobs: Array<() => Promise<void>>,
  onDone?: (done: number) => void,
) {
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const job = jobs[next++]!;
      await job();
      onDone?.(++done);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker));
}

/**
 * Re-encrypts every v1 entry this password can decrypt under the vault's v2 keys, then
 * atomically stores the new rows and deletes the old ones. Anything undecryptable stays
 * put (it may belong to another master password).
 */
export async function migrateLegacyEntries(
  backend: VaultBackend,
  vault: OpenVault,
  keys: VaultKeys,
  password: string,
  legacy: LegacyEntry[],
  onProgress?: (p: UnlockProgress) => void,
): Promise<MigrationReport> {
  const decrypted: Array<{ legacyId: string; entry: DecryptedEntry }> = [];
  onProgress?.({ phase: "migrating", done: 0, total: legacy.length });
  await decryptAll(
    4,
    legacy.map((l) => async () => {
      try {
        const entry = await decryptLegacyV1<DecryptedEntry>(
          { ciphertext: l.ciphertext, iv: l.iv, salt: l.salt },
          password,
        );
        if (isLogin(entry)) decrypted.push({ legacyId: l.id, entry });
      } catch {
        // not ours
      }
    }),
    (done) => onProgress?.({ phase: "migrating", done, total: legacy.length }),
  );

  let migrated = 0;
  for (let i = 0; i < decrypted.length; i += BATCH_SIZE) {
    const slice = decrypted.slice(i, i + BATCH_SIZE);
    const sealed: Array<{ blob: BlobEntry; entry: DecryptedEntry }> = [];
    for (const d of slice) {
      const id = generateEntryId();
      const blob = { id, ...(await encryptEntry(keys, id, d.entry)) };
      // Never delete the original unless the replacement provably decrypts.
      await decryptEntry(keys, id, blob);
      sealed.push({ blob, entry: d.entry });
    }
    await backend.migrate(
      keys.tagHex,
      sealed.map((s) => s.blob),
      slice.map((d) => d.legacyId),
    );
    const now = Math.floor(Date.now() / 1000);
    for (const s of sealed) vault.putItem({ id: s.blob.id, entry: s.entry, revision: s.blob.iv, updatedAt: now });
    migrated += slice.length;
  }
  return { migrated, remaining: legacy.length - migrated };
}

// Unknown kinds remain encrypted in storage, outside password lists and exports.
// Earlier clients wrote untagged logins.
function isLogin(entry: DecryptedEntry): boolean {
  return entry != null && (entry.kind === undefined || entry.kind === "login") && typeof entry.password === "string";
}

async function readVault(backend: VaultBackend, keys: VaultKeys, entries: StoredEntry[]): Promise<OpenVault> {
  const vault = new OpenVault(backend, keys);
  for (const e of entries) {
    try {
      const entry = await decryptEntry<DecryptedEntry>(keys, e.id, e);
      if (isLogin(entry)) vault.putItem({ id: e.id, entry, revision: e.iv, updatedAt: e.updatedAt });
    } catch {
      vault.unreadable++;
    }
  }
  return vault;
}

/** Opens a vault again from its exported keys, with what the backend holds now. */
export async function resumeVault(backend: VaultBackend, saved: ExportedKeys): Promise<OpenVault> {
  const res = await backend.getVault(saved.tag);
  if (!res) throw new ApiError("Vault not found", 404);
  const keys = await importKeys(saved);
  if (!(await verifyKeyCheck(keys, res.vault.keyCheck))) throw new VaultIntegrityError();
  return readVault(backend, keys, res.entries);
}

async function loadVault(
  backend: VaultBackend,
  root: VaultRoot,
  password: string,
  legacy: LegacyEntry[],
  legacyMatches: boolean,
  onProgress?: (p: UnlockProgress) => void,
  retried = false,
): Promise<OpenVault> {
  onProgress?.({ phase: "loading" });
  let res = await backend.getVault(root.tagHex);
  if (!res) {
    // Create the vault: v1 migration, or a user-confirmed new vault.
    const salt = generateVaultSalt();
    const keys = await openVault(root, salt);
    try {
      await backend.createVault(root.tagHex, toBase64(salt), await makeKeyCheck(keys));
    } catch (e) {
      // Another tab won the race; fall through and load what it created.
      if (!(e instanceof ApiError && e.status === 409)) throw e;
    }
    res = await backend.getVault(root.tagHex);
    if (!res) throw new Error("Could not create the vault");
  }
  const keys = await openVault(root, fromBase64(res.vault.salt));
  if (!(await verifyKeyCheck(keys, res.vault.keyCheck))) throw new VaultIntegrityError();

  const vault = await readVault(backend, keys, res.entries);
  if (legacyMatches) {
    try {
      vault.migration = await migrateLegacyEntries(backend, vault, keys, password, legacy, onProgress);
    } catch (e) {
      // Another tab or device upgraded them first: load what it stored.
      if (e instanceof ApiError && e.status === 409 && !retried) {
        return loadVault(backend, root, password, await backend.listLegacy(), true, onProgress, true);
      }
      // The old rows are still there. Never keep someone out of their vault over this.
      vault.migration = { migrated: 0, remaining: 0, failed: true };
    }
  } else if (legacy.length > 0) {
    vault.migration = { migrated: 0, remaining: legacy.length };
  }
  return vault;
}

export interface UnlockOptions {
  /** Allow `OpenVault.exportKeys`, for a client that closes between uses. */
  keepKeys?: boolean;
}

/**
 * Derives the vault for `password` and decides what unlocking it means. Never writes
 * anything; the returned plan's `open()` / `create()` does.
 */
export async function planUnlock(
  backend: VaultBackend,
  password: string,
  onProgress?: (p: UnlockProgress) => void,
  { keepKeys = false }: UnlockOptions = {},
): Promise<UnlockPlan> {
  onProgress?.({ phase: "deriving" });
  const { salt, params } = await backend.getKdf();
  const root = { ...(await unlockRoot(password, salt, params)), exportable: keepKeys };

  const [existing, legacy] = await Promise.all([backend.getVault(root.tagHex), backend.listLegacy()]);
  const legacyMatches = await probeLegacy(legacy, password);

  if (existing || legacyMatches) {
    return {
      kind: "open",
      open: () => loadVault(backend, root, password, legacy, legacyMatches, onProgress),
    };
  }
  return {
    kind: "create",
    create: () => loadVault(backend, root, password, [], false, onProgress),
  };
}

// ---------------------------------------------------------------------------
// Several vaults open at once
// ---------------------------------------------------------------------------

export class VaultManager {
  declare readonly backend: VaultBackend;
  declare private readonly options: UnlockOptions;

  constructor(backend: VaultBackend, options: UnlockOptions = {}) {
    this.backend = backend;
    this.options = options;
  }

  private readonly open = new Map<string, OpenVault>();

  get vaults(): OpenVault[] {
    return [...this.open.values()];
  }

  /** Refresh only already-unlocked vaults. A concurrent lock cannot reopen one. */
  async refresh(): Promise<void> {
    const results = await Promise.allSettled(this.vaults.map((v) => v.refresh()));
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
    }
  }

  /** Same as `planUnlock`, but opened vaults are registered with this manager. */
  async plan(password: string, onProgress?: (p: UnlockProgress) => void): Promise<UnlockPlan> {
    const plan = await planUnlock(this.backend, password, onProgress, this.options);
    const register = async (p: Promise<OpenVault>) => {
      const v = await p;
      const dup = this.open.get(v.tag);
      if (dup) return dup;
      this.open.set(v.tag, v);
      return v;
    };
    if (plan.kind === "open") return { kind: "open", open: () => register(plan.open()) };
    if (plan.kind === "create") return { kind: "create", create: () => register(plan.create()) };
    return plan;
  }

  /** All entries from every open vault, newest first. */
  items(): Array<VaultItem & { vault: OpenVault }> {
    return this.vaults
      .flatMap((vault) => vault.items().map((i) => ({ ...i, vault })))
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  }

  find(tag: string): OpenVault | undefined {
    return this.open.get(tag);
  }

  lock(tag: string) {
    this.open.delete(tag);
  }

  lockAll() {
    this.open.clear();
  }

  get isUnlocked(): boolean {
    return this.open.size > 0;
  }
}

/** True when this account/device has no vault and no v1 data: the first-run flow. */
export async function isFirstRun(backend: VaultBackend): Promise<boolean> {
  const { tags, legacyCount } = await backend.listVaults();
  return tags.length === 0 && legacyCount === 0;
}

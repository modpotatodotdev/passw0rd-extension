import { encryptEntry, generateEntryId, importKeys, toBase64, fromBase64 } from "@passw0rd/crypto";
import type { DecryptedEntry } from "@passw0rd/types";
import { describe, expect, it } from "vitest";
import {
  ApiClient,
  ApiError,
  LOCAL_V1_KEY,
  LOCAL_V2_KEY,
  LocalBackend,
  MemoryStore,
  RemoteBackend,
  VaultIntegrityError,
  VaultManager,
  isFirstRun,
  planUnlock,
  resumeVault,
} from "../src/index";

// Small Argon2 cost so the suite is quick; production parameters are covered by the
// crypto package's known-answer tests.
function seededBackend() {
  const store = new MemoryStore();
  store.data.set(
    LOCAL_V2_KEY,
    JSON.stringify({ kdf: { salt: toBase64(new Uint8Array(16).fill(5)), m: 64, t: 1, p: 1 }, vaults: {} }),
  );
  return { store, backend: new LocalBackend(store) };
}

const entry = (title: string, extra: Partial<DecryptedEntry> = {}): DecryptedEntry => ({
  title,
  username: `${title}@example.com`,
  password: `pw-${title}`,
  url: `https://${title}.example`,
  notes: "",
  category: "Login",
  favorite: false,
  ...extra,
});

const PW = "correct horse battery staple";

async function unlockNew(m: VaultManager, pw: string) {
  const plan = await m.plan(pw);
  expect(plan.kind).toBe("create");
  if (plan.kind !== "create") throw new Error("unreachable");
  return plan.create();
}
async function unlockExisting(m: VaultManager, pw: string) {
  const plan = await m.plan(pw);
  expect(plan.kind).toBe("open");
  if (plan.kind !== "open") throw new Error("unreachable");
  return plan.open();
}

/** v1 encrypt path as the old app did it (PBKDF2-SHA256 600k, per-entry salt). */
async function v1Encrypt(plain: object, password: string) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: 600_000, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(JSON.stringify(plain)));
  return { encrypted_data: toBase64(ct), iv: toBase64(iv), salt: toBase64(salt) };
}

describe("old entries under several passwords", () => {
  const row = async (id: string, title: string, pw: string) => ({ id, ...(await v1Encrypt(entry(title), pw)) });

  it("one entry saved under a typo does not hide the rest", async () => {
    const { store, backend } = seededBackend();
    store.data.set(
      LOCAL_V1_KEY,
      JSON.stringify([await row("1", "typo", "correct horse battery stapel"), await row("2", "mail", PW), await row("3", "bank", PW)]),
    );
    const v = await unlockExisting(new VaultManager(backend), PW);
    expect(v.items().map((i) => i.entry.title).sort()).toEqual(["bank", "mail"]);
    expect(v.migration).toEqual({ migrated: 2, remaining: 1 });
    // Next time there is nothing left for this password, but the leftover is still reported.
    const again = await unlockExisting(new VaultManager(backend), PW);
    expect(again.items()).toHaveLength(2);
    expect(again.migration).toEqual({ migrated: 0, remaining: 1 });
  }, 30_000);

  it("a failed upgrade still opens the vault and keeps the old entries", async () => {
    const { store, backend } = seededBackend();
    await (await unlockNew(new VaultManager(backend), PW)).add(entry("new"));
    store.data.set(LOCAL_V1_KEY, JSON.stringify([await row("1", "old", PW)]));
    backend.migrate = async () => {
      throw new ApiError("Password limit reached", 403, "tier_limit");
    };
    const v = await unlockExisting(new VaultManager(backend), PW);
    expect(v.items().map((i) => i.entry.title)).toEqual(["new"]);
    expect(v.migration?.failed).toBe(true);
    expect((await backend.listVaults()).legacyCount).toBe(1);
  }, 30_000);
});

describe("vault lifecycle", () => {
  it("first run: unknown password asks for confirmation, then creates and persists a vault", async () => {
    const { backend } = seededBackend();
    expect(await isFirstRun(backend)).toBe(true);
    const m = new VaultManager(backend);
    const vault = await unlockNew(m, PW);
    expect(vault.tag).toMatch(/^[0-9a-f]{32}$/);
    await vault.add(entry("alpha"));
    const [second] = await vault.addMany([entry("beta"), entry("gamma")]);
    expect(second).toBeDefined();
    expect(vault.items()).toHaveLength(3);
    expect(await isFirstRun(backend)).toBe(false);

    // Lock, then unlock again with the same password: found directly by tag.
    m.lockAll();
    expect(m.isUnlocked).toBe(false);
    const again = await unlockExisting(new VaultManager(backend), PW);
    expect(again.items().map((i) => i.entry.title).sort()).toEqual(["alpha", "beta", "gamma"]);
    expect(again.unreadable).toBe(0);
  });

  it("stores only ciphertext", async () => {
    const { store, backend } = seededBackend();
    await (await unlockNew(new VaultManager(backend), PW)).add(entry("secretsite", { password: "hunter2-hunter2" }));
    const raw = store.data.get(LOCAL_V2_KEY)!;
    expect(raw).not.toContain("secretsite");
    expect(raw).not.toContain("hunter2");
    expect(raw).not.toContain(PW);
  });

  it("update and remove", async () => {
    const { backend } = seededBackend();
    const v = await unlockNew(new VaultManager(backend), PW);
    const a = await v.add(entry("a"));
    await v.update(a.id, entry("a", { password: "changed" }));
    await v.remove((await v.add(entry("b"))).id);
    const reopened = await unlockExisting(new VaultManager(backend), PW);
    expect(reopened.items()).toHaveLength(1);
    expect(reopened.items()[0]!.entry.password).toBe("changed");
  });

  it("a different password is a different vault and never sees the first one's entries", async () => {
    const { backend } = seededBackend();
    const m = new VaultManager(backend);
    const a = await unlockNew(m, PW);
    await a.add(entry("work"));

    const plan = await new VaultManager(backend).plan("a completely different one");
    expect(plan.kind).toBe("create"); // a typo does not silently create anything
    expect((await backend.listVaults()).tags).toHaveLength(1);
  });

  it("several vaults can be open at once, with independent entries", async () => {
    const { backend } = seededBackend();
    const m = new VaultManager(backend);
    const work = await unlockNew(m, PW);
    await work.add(entry("work-site"));
    const home = await unlockNew(m, "another long master password");
    await home.add(entry("home-site"));

    expect(m.vaults).toHaveLength(2);
    expect(m.items().map((i) => i.entry.title).sort()).toEqual(["home-site", "work-site"]);
    expect(work.tag).not.toBe(home.tag);

    // Re-entering a password for an already open vault does not duplicate it.
    const again = await m.plan(PW);
    expect(again.kind).toBe("open");
    if (again.kind === "open") await again.open();
    expect(m.vaults).toHaveLength(2);

    m.lock(work.tag);
    expect(m.items().map((i) => i.entry.title)).toEqual(["home-site"]);
  });

  it("detects entries moved or swapped by the server", async () => {
    const { store, backend } = seededBackend();
    const v = await unlockNew(new VaultManager(backend), PW);
    await v.addMany([entry("one"), entry("two")]);
    const data = JSON.parse(store.data.get(LOCAL_V2_KEY)!);
    const vault = Object.values(data.vaults)[0] as { entries: Array<{ ciphertext: string; iv: string }> };
    const [e1, e2] = vault.entries as [typeof vault.entries[0], typeof vault.entries[0]];
    [e1.ciphertext, e2.ciphertext] = [e2.ciphertext, e1.ciphertext];
    [e1.iv, e2.iv] = [e2.iv, e1.iv];
    store.data.set(LOCAL_V2_KEY, JSON.stringify(data));
    const reopened = await unlockExisting(new VaultManager(backend), PW);
    expect(reopened.items()).toHaveLength(0);
    expect(reopened.unreadable).toBe(2);
  });

  it("detects a vault row whose salt was swapped (key check fails)", async () => {
    const { store, backend } = seededBackend();
    await (await unlockNew(new VaultManager(backend), PW)).add(entry("x"));
    const data = JSON.parse(store.data.get(LOCAL_V2_KEY)!);
    const v = Object.values(data.vaults)[0] as { salt: string };
    v.salt = toBase64(new Uint8Array(16).fill(9));
    store.data.set(LOCAL_V2_KEY, JSON.stringify(data));
    await expect(planUnlock(backend, PW).then((p) => (p.kind === "open" ? p.open() : null))).rejects.toThrow(/does not match/);
  });
});

describe("refresh and conditional writes", () => {
  const stale = { status: 409, code: "stale_entry" };

  it("rejects an outdated editor before and after refresh and never revives a deleted item", async () => {
    const { backend, store } = seededBackend();
    const manager = new VaultManager(backend);
    const a = await unlockNew(manager, PW);
    const original = await a.add(entry("first"));
    const b = await unlockExisting(new VaultManager(new LocalBackend(store)), PW);
    const { id, revision } = original;
    expect(revision).toBe((await backend.getVault(a.tag))!.entries[0]!.iv);
    await b.update(id, entry("second"));
    await expect(a.update(id, entry("stale"))).rejects.toMatchObject(stale);
    await expect(a.remove(id)).rejects.toMatchObject(stale);
    expect(a.items()[0]).toEqual(original);

    await manager.refresh();
    const latest = manager.items()[0]!;
    expect(latest.entry.title).toBe("second");
    expect(latest.revision).not.toBe(revision);
    await expect(a.update(id, entry("stale"), revision)).rejects.toMatchObject(stale);
    await expect(a.remove(id, revision)).rejects.toMatchObject(stale);
    await a.remove(id, latest.revision);
    await expect(b.update(id, entry("after-delete"))).rejects.toMatchObject({ status: 404 });
    await expect(b.remove(id)).rejects.toMatchObject({ status: 404 });
    await b.refresh();
    expect(b.items()).toEqual([]);
  });

  it("serializes cross-client initialization, independent inserts, and competing updates", async () => {
    const store = new MemoryStore();
    const one = new LocalBackend(store);
    const two = new LocalBackend(store);
    const [first, second] = await Promise.all([one.getKdf(), two.getKdf()]);
    expect(first).toEqual(second);
    const { backend, store: shared } = seededBackend();
    const a = await unlockNew(new VaultManager(backend), PW);
    const { id } = await a.add(entry("shared"));
    const b = await unlockExisting(new VaultManager(new LocalBackend(shared)), PW);
    await Promise.all([a.add(entry("left")), b.add(entry("right"))]);
    const race = await Promise.allSettled([a.update(id, entry("one")), b.update(id, entry("two"))]);
    expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(race.find((r) => r.status === "rejected")).toMatchObject({ reason: stale });
    await Promise.all([a.refresh(), b.refresh()]);
    expect(a.items()).toEqual(b.items());
    expect(a.items()).toHaveLength(3);
    expect(a.items().find((i) => i.id === id)?.entry.title).toBe(race[0].status === "fulfilled" ? "one" : "two");
  });

  it("coalesces reads, orders them around writes, and preserves the revision captured at call time", async () => {
    const { backend } = seededBackend();
    const manager = new VaultManager(backend);
    const a = await unlockNew(manager, PW);
    const { id } = await a.add(entry("initial"));
    let reads = 0;
    const read = backend.getVault.bind(backend);
    backend.getVault = (tag) => { reads++; return read(tag); };
    const first = manager.refresh();
    const duplicate = manager.refresh();
    const edit = a.update(id, entry("edited"));
    const after = manager.refresh();
    const queuedDelete = a.remove(id);
    await Promise.all([first, duplicate, edit, after, expect(queuedDelete).rejects.toMatchObject(stale)]);
    expect(reads).toBe(2);
    expect(a.items()[0]?.entry.title).toBe("edited");
    const inFlight = manager.refresh();
    manager.lockAll();
    await inFlight;
    expect(manager.items()).toEqual([]);
    expect(manager.isUnlocked).toBe(false);
  });

  it("keeps a valid snapshot on read failure, verifies the key check, and clears a deleted vault", async () => {
    const { backend } = seededBackend();
    const a = await unlockNew(new VaultManager(backend), PW);
    const item = await a.add(entry("keep"));
    const read = backend.getVault.bind(backend);
    backend.getVault = async () => { throw new ApiError("offline", 0); };
    await expect(a.refresh()).rejects.toMatchObject({ status: 0 });
    expect(a.items()).toEqual([item]);
    backend.getVault = async (tag) => {
      const snapshot = (await read(tag))!;
      snapshot.vault.keyCheck = "invalid";
      snapshot.entries = [];
      return snapshot;
    };
    await expect(a.refresh()).rejects.toBeInstanceOf(VaultIntegrityError);
    expect(a.items()).toEqual([item]);
    backend.getVault = read;
    await backend.deleteVault(a.tag);
    await expect(a.refresh()).rejects.toMatchObject({ status: 404 });
    expect(a.items()).toEqual([]);
  });

  it("preserves unfamiliar encrypted records outside password lists and edits", async () => {
    const { backend } = seededBackend();
    const a = await unlockNew(new VaultManager(backend, { keepKeys: true }), PW);
    const login = await a.add(entry("normal", { kind: "login" }));
    const id = generateEntryId();
    const keys = await importKeys(await a.exportKeys());
    const other = { id, ...(await encryptEntry(keys, id, { ...entry("other"), kind: "future" })) };
    await backend.addEntries(a.tag, [other]);
    await a.refresh();
    expect(a.items()).toEqual([login]);
    expect(a.unreadable).toBe(0);
    await expect(a.remove(id, other.iv)).rejects.toMatchObject({ status: 404 });
    await a.update(login.id, entry("edited"));
    const reopened = await unlockExisting(new VaultManager(backend), PW);
    expect(reopened.items().map((i) => i.entry.title)).toEqual(["edited"]);
    expect((await backend.getVault(a.tag))!.entries.find((i) => i.id === id)).toMatchObject(other);
  });
});

describe("v1 -> v2 migration", () => {
  it("first unlock after the upgrade re-encrypts v1 entries and deletes the old rows", async () => {
    const { store, backend } = seededBackend();
    const old = ["bank", "mail", "forum"];
    const rows = [];
    for (const [i, t] of old.entries()) {
      rows.push({
        id: `legacy-${i}`,
        ...(await v1Encrypt(entry(t), "my old master password")),
        created_at: "2025-01-01T00:00:00.000Z",
        updated_at: "2025-01-02T00:00:00.000Z",
      });
    }
    store.data.set(LOCAL_V1_KEY, JSON.stringify(rows));
    expect(await isFirstRun(backend)).toBe(false); // legacy data counts

    const m = new VaultManager(backend);
    // Not a "create a new vault?" prompt: v1 data proves this is the user's password.
    const vault = await unlockExisting(m, "my old master password");
    expect(vault.migration).toEqual({ migrated: 3, remaining: 0 });
    expect(vault.items().map((i) => i.entry.title).sort()).toEqual(old.slice().sort());
    expect(vault.items().find((i) => i.entry.title === "bank")!.entry.password).toBe("pw-bank");
    const bank = vault.items().find((i) => i.entry.title === "bank")!;
    expect(bank.revision).toBe((await backend.getVault(vault.tag))!.entries.find((i) => i.id === bank.id)!.iv);

    // Old rows are gone; the new ones are v2 and survive a re-unlock without migration.
    expect(store.data.has(LOCAL_V1_KEY)).toBe(false);
    const again = await unlockExisting(new VaultManager(backend), "my old master password");
    expect(again.migration).toBeNull();
    expect(again.items()).toHaveLength(3);
    expect(store.data.get(LOCAL_V2_KEY)).not.toContain("pw-bank");
  }, 60_000);

  it("leaves v1 entries it cannot decrypt, and migrates the ones it can", async () => {
    const { store, backend } = seededBackend();
    const mine = { id: "m1", ...(await v1Encrypt(entry("mine"), PW)) };
    const theirs = { id: "t1", ...(await v1Encrypt(entry("theirs"), "some other password")) };
    const corrupt = { id: "c1", ...(await v1Encrypt(entry("corrupt"), PW)) };
    corrupt.encrypted_data = toBase64(fromBase64(corrupt.encrypted_data).map((b, i) => (i === 0 ? b ^ 1 : b)));
    store.data.set(LOCAL_V1_KEY, JSON.stringify([mine, theirs, corrupt]));

    const vault = await unlockExisting(new VaultManager(backend), PW);
    expect(vault.migration).toEqual({ migrated: 1, remaining: 2 });
    expect(vault.items().map((i) => i.entry.title)).toEqual(["mine"]);
    const left = JSON.parse(store.data.get(LOCAL_V1_KEY)!);
    expect(left.map((r: { id: string }) => r.id).sort()).toEqual(["c1", "t1"]);
  }, 60_000);

  it("unlocking with a password that matches no v1 data does not touch it", async () => {
    const { store, backend } = seededBackend();
    store.data.set(LOCAL_V1_KEY, JSON.stringify([{ id: "x", ...(await v1Encrypt(entry("x"), PW)) }]));
    const plan = await new VaultManager(backend).plan("not the old password");
    expect(plan.kind).toBe("create");
    expect(JSON.parse(store.data.get(LOCAL_V1_KEY)!)).toHaveLength(1);
  }, 60_000);
});

describe("ApiClient", () => {
  function fakeFetch(handler: (url: string, init: RequestInit) => { status?: number; body: unknown; headers?: Record<string, string> }) {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      const r = handler(url, init);
      return new Response(JSON.stringify(r.body), { status: r.status ?? 200, headers: r.headers });
    }) as unknown as typeof fetch;
    return { calls, fetchImpl };
  }

  it("sends the cookie by default and a bearer token when configured", async () => {
    const f = fakeFetch(() => ({ body: { success: true, data: { ok: 1 } } }));
    await new ApiClient({ baseUrl: "https://api.example/", fetchImpl: f.fetchImpl }).me();
    expect(f.calls[0]!.url).toBe("https://api.example/api/auth/me");
    expect(f.calls[0]!.init.credentials).toBe("include");

    const g = fakeFetch(() => ({ body: { success: true, data: {} } }));
    await new ApiClient({ baseUrl: "", getToken: () => "tok", fetchImpl: g.fetchImpl }).kdf();
    expect((g.calls[0]!.init.headers as Record<string, string>).Authorization).toBe("Bearer tok");
    expect(g.calls[0]!.init.credentials).toBe("omit");
  });

  it("uses a mandatory precondition for remote edits and never falls back to legacy writes", async () => {
    let supported = false;
    const f = fakeFetch((_url, init) => {
      if (init.method === "GET") return { body: { success: true, data: supported ? { conditionalWrites: true } : {} } };
      return { status: 409, body: { success: false, error: "Changed", code: "stale_entry" } };
    });
    const remote = new RemoteBackend(new ApiClient({ baseUrl: "", fetchImpl: f.fetchImpl }));
    const blob = { ciphertext: "new", iv: "newIV" };
    await remote.getVault("v");
    await expect(remote.updateEntry("v", "id", blob, "previous")).rejects.toMatchObject({ status: 428 });
    await expect(remote.deleteEntry("v", "id", "previous")).rejects.toMatchObject({ status: 428 });
    expect(f.calls).toHaveLength(1);
    supported = true;
    await remote.getVault("v");
    await expect(remote.updateEntry("v", "id", blob, "previous")).rejects.toMatchObject({ code: "stale_entry" });
    await expect(remote.deleteEntry("v", "id", "previous")).rejects.toMatchObject({ status: 409 });
    expect(f.calls.map(({ init }) => init.method)).toEqual(["GET", "GET", "PUT", "DELETE"]);
    for (const { url, init } of f.calls.slice(2)) {
      expect(url).toBe("/api/vaults/v/entries/id/conditional");
      expect(new Headers(init.headers).get("X-Passw0rd-Revision")).toBe("previous");
    }
    supported = false;
    await remote.getVault("v");
    await expect(remote.deleteEntry("v", "id", "previous")).rejects.toMatchObject({ status: 428 });
    expect(f.calls).toHaveLength(5);
  });

  it("maps error envelopes to ApiError with code and Retry-After", async () => {
    const f = fakeFetch(() => ({
      status: 429,
      body: { success: false, error: "Too many requests", code: "rate_limited" },
      headers: { "Retry-After": "12" },
    }));
    const err = await new ApiClient({ baseUrl: "", fetchImpl: f.fetchImpl }).me().catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(429);
    expect(err.code).toBe("rate_limited");
    expect(err.retryAfter).toBe(12);

    const limit = fakeFetch(() => ({ status: 403, body: { success: false, error: "Password limit reached", code: "tier_limit" } }));
    const e2 = await new ApiClient({ baseUrl: "", fetchImpl: limit.fetchImpl }).createEntry("t", { id: "i", ciphertext: "c", iv: "v" }).catch((e) => e);
    expect(e2.code).toBe("tier_limit");
  });

  it("reports network failure as status 0", async () => {
    const api = new ApiClient({ baseUrl: "", fetchImpl: (async () => { throw new TypeError("offline"); }) as unknown as typeof fetch });
    const e = await api.me().catch((x) => x);
    expect(e.status).toBe(0);
  });
});

describe("keeping a vault open between uses", () => {
  it("reopens from exported keys with what is stored now, and can write", async () => {
    const { backend } = seededBackend();
    const m = new VaultManager(backend, { keepKeys: true });
    const first = await unlockNew(m, PW);
    await first.add(entry("A"));
    const saved = await first.exportKeys();
    await first.add(entry("B"));

    const again = await resumeVault(backend, saved);
    expect(again.items().map((i) => i.entry.title).sort()).toEqual(["A", "B"]);
    await again.add(entry("C"));
    const fresh = await unlockExisting(new VaultManager(backend), PW);
    expect(fresh.items()).toHaveLength(3);
  });
  it("does not hand out keys unless asked to at unlock, or accept the wrong ones", async () => {
    const { backend } = seededBackend();
    const vault = await unlockNew(new VaultManager(backend), PW);
    await expect(vault.exportKeys()).rejects.toThrow();
    await expect(resumeVault(backend, { tag: vault.tag, key: toBase64(new Uint8Array(32)) })).rejects.toThrow("does not match");
  });
});

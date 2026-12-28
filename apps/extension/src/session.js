// What the popup and the background script share: where the open vault is kept, and the
// way to the backend it came from. Content scripts never import this.

import { ApiClient, ApiError, LocalBackend, RemoteBackend, resumeVault } from "@passw0rd/client";

const API_URL = "__API_URL__"; // replaced at build time
export const SESSION_COOKIE = "__Host-passw0rd_session";
export const API_HOST = new URL(API_URL).hostname;

/** storage.session: active vault with a flat list of other unlocked vaults. Trusted contexts only. */
export const VAULT = "passw0rd_vault";
/** storage.session: a login that was just typed, until it is saved or dismissed. */
export const PENDING = "passw0rd_pending_save";
/** storage.local: "true" to use a vault on this device, without an account. */
export const LOCAL_MODE = "passw0rd_local_mode";
export const LOCK_ALARM = "lock";
/** The vault closes this long after it was last used. */
const LOCK_AFTER_MS = 15 * 60_000;
export const FIRST_STEP = "passw0rd_first_step";
export const EPOCH = "passw0rd_lock_epoch";

export const readLocal = async (key) => (await chrome.storage.local.get(key))[key];
export const readSession = async (key) => (await chrome.storage.session.get(key))[key];
export const isLocal = async () => (await readLocal(LOCAL_MODE)) === "true";

/** The website's session. Read when needed and never copied anywhere. */
export async function sessionToken() {
  return (await chrome.cookies.get({ url: API_URL, name: SESSION_COOKIE }))?.value ?? null;
}
export const endSessionCookie = () => chrome.cookies.remove({ url: API_URL, name: SESSION_COOKIE });

export const api = new ApiClient({ baseUrl: API_URL, getToken: sessionToken });

const localStore = {
  get: async (key) => {
    const value = await readLocal(key);
    return typeof value === "string" ? value : null;
  },
  set: (key, value) => chrome.storage.local.set({ [key]: value }),
  remove: (key) => chrome.storage.local.remove(key),
};

// Pin an operation to one account, even if the cookie changes between its requests.
// Only a session-scoped fingerprint is cached, never a copy of the bearer token.
export async function account() {
  if (await isLocal()) return "local";
  return tokenOwner(await sessionToken());
}

async function tokenOwner(token) {
  if (!token) return null;
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}

export async function backend(owner) {
  if (!owner || owner !== await account()) throw new Error("The account changed. Open passw0rd again.");
  if (owner === "local") return new LocalBackend(localStore);
  return new RemoteBackend(new ApiClient({
    baseUrl: API_URL,
    getToken: async () => {
      const token = await sessionToken();
      if (owner !== await tokenOwner(token)) throw new Error("The account changed. Open passw0rd again.");
      return token;
    },
  }));
}

export const isLogin = (entry) => entry.kind == null || entry.kind === "login";
export const listOf = (vault) => vault.items().map(({ id, revision, entry }) => ({ ...entry, id, revision }));
export const lockEpoch = () => readSession(EPOCH);
export const openVaults = (cached) => {
  if (!cached) return [];
  const { others, ...active } = cached;
  return [active, ...others];
};

// Serialize short storage transactions across the worker and all extension windows.
// Never wait for a server, decryption or a user decision while holding this lock.
export const withSession = (work) => navigator.locks.request("passw0rd-session", work);

async function write(vaults) {
  if (!vaults.length) {
    await chrome.storage.session.remove(VAULT);
    await chrome.alarms.clear(LOCK_ALARM);
    return null;
  }
  const [active, ...others] = vaults;
  const next = { ...active, others };
  await chrome.alarms.create(LOCK_ALARM, { when: Math.min(...vaults.map((v) => v.touchedAt)) + LOCK_AFTER_MS });
  await chrome.storage.session.set({ [VAULT]: next });
  return next;
}

async function locked(remaining) {
  // A full session quota must never prevent a lock. Free the secrets before
  // allocating the epoch or clearing the badge.
  const cached = await write(remaining);
  await chrome.storage.session.remove(FIRST_STEP);
  // A login waiting to be saved stays, because unlocking or signing in is often how
  // someone gets to save it. It has to be asked about again: the new id cancels a save
  // on its way and the buttons already shown, and no destination stays pinned.
  const pending = await readSession(PENDING);
  const kept = !!pending && await chrome.storage.session
    .set({ [PENDING]: { ...pending, id: crypto.randomUUID(), wanted: false, conflict: false, targets: {} } })
    .then(() => true, () => false);
  if (!kept) await chrome.storage.session.remove(PENDING);
  await chrome.storage.session.set({ [EPOCH]: crypto.randomUUID() });
  if (!kept) await chrome.action.setBadgeText({ text: "" });
  return cached;
}

export const lockVault = (id) => withSession(async () => {
  const cached = await readSession(VAULT);
  const remaining = id && cached?.owner === await account()
    ? openVaults(cached).filter((v) => v.openedId !== id && Date.now() - v.touchedAt < LOCK_AFTER_MS)
    : [];
  return locked(remaining);
});

async function current() {
  const cached = await readSession(VAULT);
  if (!cached) return null;
  if (!cached.owner || cached.owner !== await account()) return locked([]);
  const vaults = openVaults(cached);
  const live = vaults.filter((v) => Date.now() - v.touchedAt < LOCK_AFTER_MS);
  return live.length === vaults.length ? cached : locked(live); // a sleeping PC can delay the alarm
}

export const keptVault = () => withSession(current);

export async function addVault(vault, owner, epoch) {
  const keys = await vault.exportKeys();
  const entries = listOf(vault);
  return withSession(async () => {
    const vaults = openVaults(await current());
    if (owner !== await account() || epoch !== await lockEpoch()) throw new Error("The session changed. Unlock again.");
    const existing = vaults.find((v) => v.keys.tag === keys.tag);
    const index = existing?.index ?? Math.max(0, ...vaults.map((v) => v.index)) + 1;
    const now = Date.now();
    const active = {
      owner, keys, entries, index, touchedAt: now, syncedAt: now,
      openedId: existing?.openedId ?? crypto.randomUUID(), snapshot: crypto.randomUUID(),
    };
    return write([active, ...vaults.filter((v) => v !== existing)]);
  });
}

export const activateVault = (id) => withSession(async () => {
  const vaults = openVaults(await current());
  const next = vaults.find((v) => v.openedId === id);
  if (!next) return null;
  next.touchedAt = Date.now();
  return write([next, ...vaults.filter((v) => v !== next)]);
});

/** Counts only real use. A stale popup cannot reopen a locked vault or switch it back. */
export const keepVault = (cached) => withSession(async () => {
  const vaults = openVaults(await current());
  const active = vaults[0];
  if (!active || active.openedId !== cached.openedId || active.snapshot !== cached.snapshot) return null;
  active.touchedAt = Date.now();
  return write(vaults);
});

export const cacheEntries = (target, entries, refresh = false) => withSession(async () => {
  const vaults = openVaults(await current());
  const found = vaults.find((v) => v.openedId === target.openedId);
  if (!found || (refresh && found.snapshot !== target.snapshot)) return null;
  found.entries = entries;
  found.snapshot = crypto.randomUUID();
  found.syncedAt = Date.now();
  if (!refresh) found.touchedAt = found.syncedAt;
  return write(vaults);
});

export async function refreshVault(target) {
  // An entry that cannot be read is left out. It must not stop the others being used.
  const vault = await resumeVault(await backend(target.owner), target.keys);
  const latest = await cacheEntries(target, listOf(vault), true);
  return latest?.openedId === target.openedId ? latest : null;
}

/** Never substitute a changed login for the one the user saw and selected. */
export async function freshLogin(cached, selected) {
  let latest;
  try {
    latest = await refreshVault(cached);
  } catch (err) {
    // Offline, or the service is down: the copy on screen is the newest there is.
    if (!(err instanceof ApiError) || (err.status !== 0 && err.status < 500)) throw err;
    const seen = cached.entries.find((e) => e.id === selected.id && e.revision === selected.revision && isLogin(e));
    return seen && await keepVault(cached) ? seen : null;
  }
  const entry = latest?.entries.find((e) => e.id === selected.id && isLogin(e));
  if (!entry || entry.revision !== selected.revision || !await keepVault(latest)) return null;
  return entry;
}

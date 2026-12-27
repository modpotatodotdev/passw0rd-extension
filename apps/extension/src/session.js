// What the popup and the background script share: where the open vault is kept, and the
// way to the backend it came from. Content scripts never import this.

import { ApiClient, LocalBackend, RemoteBackend } from "@passw0rd/client";

const API_URL = "__API_URL__"; // replaced at build time
export const SESSION_COOKIE = "__Host-passw0rd_session";
export const API_HOST = new URL(API_URL).hostname;

/** storage.session: { entries, keys, touchedAt }. In memory only, and no page can read it. */
export const VAULT = "passw0rd_vault";
/** storage.session: a login that was just typed, until it is saved or dismissed. */
export const PENDING = "passw0rd_pending_save";
/** storage.local: "true" to use a vault on this device, without an account. */
export const LOCAL_MODE = "passw0rd_local_mode";
export const LOCK_ALARM = "lock";
/** The vault closes this long after it was last used. */
const LOCK_AFTER_MIN = 15;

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

export const backend = async () => ((await isLocal()) ? new LocalBackend(localStore) : new RemoteBackend(api));

/** Entries as the popup lists them. */
export const listOf = (vault) => vault.items().map((item) => ({ id: item.id, ...item.entry }));

/** Keeps the vault open for another while. */
export async function keepVault({ entries, keys }) {
  await chrome.alarms.create(LOCK_ALARM, { delayInMinutes: LOCK_AFTER_MIN });
  await chrome.storage.session.set({ [VAULT]: { entries, keys, touchedAt: Date.now() } });
}

export async function keptVault() {
  const vault = await readSession(VAULT);
  if (!vault) return null;
  if (Date.now() - vault.touchedAt <= LOCK_AFTER_MIN * 60_000) return vault; // a sleeping PC can delay the alarm
  await chrome.storage.session.remove(VAULT);
  return null;
}

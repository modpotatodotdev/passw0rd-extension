// passw0rd extension: background script.
//
// Answers the content script, which runs next to hostile pages. For the page it is on, and
// only the top one in the tab, it can learn the usernames saved for that exact site, get
// one login the user clicked, and offer or save a login that was just typed. The site is
// always the one the browser says sent the message, never one named in it.

import { ApiError, resumeVault } from "@passw0rd/client";
import { PREFS, preferences } from "./preferences.js";
import { addressAction } from "./wallet-address.js";
import { sameSite } from "./match.js";
import {
  API_HOST, FIRST_STEP, LOCK_ALARM, PENDING, SESSION_COOKIE,
  backend, cacheEntries, freshLogin, isLocal, isLogin, keptVault, listOf, lockEpoch,
  lockVault, openVaults, readSession, sessionToken, withSession,
} from "./session.js";

/** Our own site: its password field takes the master password, never a login to save. */
const OURS = /(^|\.)usepassw0rd\.com\.?$/;
/** Long enough to land on the page after logging in, short enough not to surprise. */
const OFFER_FOR_MS = 60_000;
/** A typed login that is neither saved nor turned down is forgotten after this. */
const FORGET_AFTER_MIN = 10;
const FORGET_ALARM = "forget";

// Left behind by earlier versions.
// Already the default. Said out loud because everything depends on it.
void chrome.storage.session.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" }).catch(() => {});

chrome.runtime.onInstalled.addListener(() => chrome.storage.local.remove(["passw0rd_token", "passw0rd_multiformat_gen"]));

// A cookie change invalidates every vault and any pending save for this account.
chrome.cookies.onChanged.addListener(async ({ cookie, removed, cause }) => {
  if (cookie.name !== SESSION_COOKIE || cookie.domain !== API_HOST) return;
  if (removed && cause === "overwrite") return; // the matching "set" event follows
  if (!await isLocal()) await lockVault();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === LOCK_ALARM) void keptVault(); // prune only the expired vaults
  if (alarm.name === FORGET_ALARM) void withSession(async () => {
    if (!await readPending()) await clearSave();
  });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes[PREFS]) return;
  void withSession(async () => {
    const pending = await readPending();
    if (pending && !(await preferences(pending.hostname)).save) await clearSave();
    await chrome.storage.session.remove(FIRST_STEP);
  });
});

/** The page a message came from, or null when it may not ask for anything. */
function pageOf(sender) {
  if (sender.tab?.id === undefined || sender.frameId !== 0) return null;
  try {
    const url = new URL(sender.url);
    // A sandboxed page has the address of a site without being that site.
    if (sender.origin !== url.origin) return null;
    return /^https?:$/.test(url.protocol) && !OURS.test(url.hostname) ? url : null;
  } catch {
    return null;
  }
}

const badge = async (text) => {
  await chrome.action.setBadgeBackgroundColor({ color: "#ffe83d" });
  await chrome.action.setBadgeTextColor?.({ color: "#121210" });
  await chrome.action.setBadgeText({ text });
};

/** Opens the popup if the browser lets us. When it does not, the page says where to click. */
const openPopup = () => chrome.action.openPopup().then(() => true, () => false);

// --- logging in --------------------------------------------------------------------------

/** Usernames only. A password leaves for the page after a click, one at a time. */
async function loginsFor(page) {
  const vault = await keptVault();
  if (!vault) return { state: (await isLocal()) || (await sessionToken()) ? "locked" : "none" };
  const logins = vault.entries
    .filter((e) => isLogin(e) && sameSite(e.url, page.origin))
    .map((e) => ({ id: e.id, username: e.username || "", title: e.title || "" }));
  return { state: "open", snapshot: vault.snapshot, logins };
}

async function loginToFill(page, { id, snapshot, usernameOnly }) {
  const vault = await keptVault();
  if (!vault || vault.snapshot !== snapshot) return null;
  const entry = vault.entries.find((e) => e.id === id && isLogin(e) && sameSite(e.url, page.origin));
  if (!entry) return null;
  const fresh = await freshLogin(vault, entry);
  if (!fresh || !sameSite(fresh.url, page.origin) || !(await preferences(page.hostname)).inline) return null;
  return { username: fresh.username || "", password: usernameOnly ? "" : fresh.password || "" };
}

// --- saving ------------------------------------------------------------------------------

const readPending = async () => {
  const pending = await readSession(PENDING);
  return pending && Date.now() - pending.at < FORGET_AFTER_MIN * 60_000 ? pending : null;
};

/** The saved login a typed one belongs to. Change-password pages do not say whose it is. */
function savedLogin(entries, pending) {
  const here = entries.filter((e) => isLogin(e) && sameSite(e.url, pending.url));
  return here.find((e) => (e.username || "") === pending.username) ?? (pending.username === "" && here.length === 1 ? here[0] : undefined);
}

// Pin the original version as soon as a login is offered, even if the user changes
// destinations or another window refreshes before they click Update.
function pin(vault, pending) {
  const old = savedLogin(vault.entries, pending);
  return old ? { id: old.id, revision: old.revision, username: old.username } : null;
}

async function describe(pending, target) {
  const vaults = openVaults(await keptVault());
  const dest = target ? vaults.find((v) => v.openedId === target) : vaults[0];
  if (target && !dest) return null;
  const choose = !target && vaults.length > 1;
  return withSession(async () => {
    const current = await readPending();
    if (current?.id !== pending.id || !(await preferences(current.hostname)).save) return null;
    if (dest && !Object.hasOwn(current.targets, dest.openedId)) {
      current.targets[dest.openedId] = pin(dest, current);
      await chrome.storage.session.set({ [PENDING]: current });
    }
    const old = !choose && dest && current.targets[dest.openedId];
    return {
      id: current.id, hostname: current.hostname, username: current.username || old?.username || "",
      update: !!old, choose, wanted: current.wanted === true && vaults.length === 1, conflict: !!current.conflict,
    };
  });
}

/**
 * "shop.example" and "login.shop.example", for a login that goes on elsewhere on the same site.
 * Not "a.shop.example" and "b.shop.example": on shared hosting those are different people.
 */
function related(from, to) {
  if (from.startsWith("https:") && !to.startsWith("https:")) return false;
  const [a, b] = [from, to].map((url) => new URL(url).hostname.replace(/^www\./, ""));
  return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}


async function rememberName(page, sender, { username }, epoch) {
  if (!sender.tab.active) return;
  await withSession(async () => {
    if (epoch !== await lockEpoch()) return;
    await chrome.storage.session.set({
      [FIRST_STEP]: { tabId: sender.tab.id, url: page.origin, username: String(username ?? "").slice(0, 500), at: Date.now() },
    });
  });
}

async function nameFor(page, sender) {
  const step = await readSession(FIRST_STEP);
  const fresh = step && step.tabId === sender.tab.id && Date.now() - step.at < 5 * 60_000 && related(step.url, page.origin);
  return fresh ? step.username : "";
}

/** `quiet` is for a password that was just made: keep it safe, and ask once it is used. */
async function offerSave(page, sender, message, epoch) {
  if (!message.password || !sender.tab.active) return null;
  const pending = {
    id: crypto.randomUUID(),
    url: page.origin,
    hostname: page.hostname,
    username: String(message.username || (await nameFor(page, sender))).slice(0, 500),
    password: String(message.password).slice(0, 5000),
    tabId: sender.tab.id,
    at: Date.now(),
  };
  const vault = await keptVault();
  if (vault && savedLogin(vault.entries, pending)?.password === pending.password) return null;
  pending.targets = Object.fromEntries(openVaults(vault).map((v) => [v.openedId, pin(v, pending)]));
  const offered = await withSession(async () => {
    if (epoch !== await lockEpoch() || !(await preferences(page.hostname)).save) return false;
    await chrome.storage.session.set({ [PENDING]: pending });
    await chrome.alarms.create(FORGET_ALARM, { delayInMinutes: FORGET_AFTER_MIN });
    await badge("SAVE");
    if (!message.quiet) await chrome.storage.session.remove(FIRST_STEP);
    return true;
  });
  return offered && !message.quiet ? describe(pending) : null;
}

/** What this tab may save: its own login, for a little while, on the site it was typed on. */
async function pendingFor(page, sender) {
  const pending = await readPending();
  if (!pending || pending.tabId !== sender.tab.id || Date.now() - pending.at > OFFER_FOR_MS) return null;
  return related(pending.url, page.origin) ? pending : null;
}

async function clearSave() {
  await chrome.storage.session.remove(PENDING);
  await badge("");
}

/** Leaves alone a newer one from another tab. */
const dismissSave = (id) => withSession(async () => {
  if (id === (await readSession(PENDING))?.id) await clearSave();
});

const changePending = (id, edit) => withSession(async () => {
  const pending = await readPending();
  if (!pending || pending.id !== id) return null;
  edit(pending);
  await chrome.storage.session.set({ [PENDING]: pending });
  return pending;
});

const expired = () => ({ error: "Open passw0rd in your toolbar to review this login." });

async function conflict(pending, dest, entries) {
  // Invalidate old buttons before a fresh decision in the toolbar.
  await changePending(pending.id, (current) => {
    current.id = crypto.randomUUID();
    current.wanted = false;
    current.conflict = true;
    current.targets[dest.openedId] = pin({ entries }, current);
  });
  await cacheEntries(dest, entries, true);
  return { conflict: true, error: "This login changed. Open passw0rd in your toolbar to review it." };
}

/** A page can never pick a vault. The destination selector belongs to the toolbar. */
async function save(id, update, target) {
  const pending = await readPending();
  if (!pending || pending.id !== id || !(await preferences(pending.hostname)).save) return expired();
  const vaults = openVaults(await keptVault());
  if (!vaults.length) {
    if (target || !await changePending(id, (p) => { p.wanted = true; })) return expired();
    return { locked: true, opened: await openPopup() };
  }
  if (!target && (vaults.length > 1 || pending.conflict)) return { choose: true, opened: await openPopup() };
  const dest = target ? vaults.find((v) => v.openedId === target) : vaults[0];
  if (!dest || !Object.hasOwn(pending.targets, dest.openedId)) return expired();
  const original = pending.targets[dest.openedId];
  try {
    const vault = await resumeVault(await backend(dest.owner), dest.keys);
    if (vault.unreadable) return { error: "Some logins could not be read. Check your vault before saving." };
    const entries = listOf(vault);
    const old = savedLogin(entries, pending);
    if (old?.id !== original?.id || old?.revision !== original?.revision) return conflict(pending, dest, entries);
    if (!!old !== update) {
      const next = await changePending(id, (p) => { p.wanted = false; });
      return next ? { changed: await describe(next, target) } : expired();
    }
    // A lock or account change cancels saves still waiting for this read.
    if ((await readPending())?.id !== id || !(await preferences(pending.hostname)).save) return expired();
    if (old) {
      const { entry } = vault.items().find((i) => i.id === old.id);
      const url = /^http:/i.test(entry.url) && pending.url.startsWith("https:") ? pending.url : entry.url;
      await vault.update(old.id, { ...entry, url, password: pending.password }, original.revision);
    } else {
      await vault.add({
        title: pending.hostname,
        username: pending.username,
        password: pending.password,
        url: pending.url,
        notes: "",
        category: "Login",
        favorite: false,
      });
    }
    // A late result can update only this still-open vault, never reopen or switch it.
    await cacheEntries(dest, listOf(vault));
    await dismissSave(id);
    return { saved: true, update: !!old };
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) return { error: "You are signed out. Sign in at usepassw0rd.com, then save it from the toolbar." };
    if (err instanceof ApiError && [404, 409].includes(err.status)) {
      const fresh = await resumeVault(await backend(dest.owner), dest.keys).catch(() => null);
      if (fresh && !fresh.unreadable) return conflict(pending, dest, listOf(fresh));
      return { error: "This login changed. Refresh your vault before saving." };
    }
    if (err instanceof ApiError && err.status === 428) return { error: "This server cannot check for conflicting changes yet. Try again later." };
    return { error: err?.message || "Could not save this login." };
  }
}

/** One at a time, and once each: a second click gets the answer to the first. */
let queue = Promise.resolve();
const saving = new Map();
function saveOnce(pending, message, target) {
  if (!pending || pending.id !== message.id) return Promise.resolve(expired());
  if (!saving.has(pending.id)) {
    const work = queue.then(() => save(pending.id, message.update === true, target)).finally(() => saving.delete(pending.id));
    queue = work.catch(() => {});
    saving.set(pending.id, work);
  }
  return saving.get(pending.id);
}

// --- messages ----------------------------------------------------------------------------

async function answer(message, sender) {
  if (sender.url?.startsWith(chrome.runtime.getURL(""))) {
    if (message?.type === "CLEAR_PENDING_SAVE") return dismissSave(message.id);
    const pending = await readPending();
    if (message?.type === "SAVE_PENDING" && message.target) return saveOnce(pending, message, message.target);
    if (message?.type === "DESCRIBE_PENDING" && pending) return describe(pending, message.target);
    return null;
  }
  const page = pageOf(sender);
  if (!page) return null;
  const epoch = await lockEpoch();
  const prefs = await preferences(page.hostname);
  if (prefs.blocked) return null;
  switch (message?.type) {
    case "ADDRESS": return addressAction(message, page, sender, prefs);
    case "LOGINS_FOR_PAGE": return prefs.inline ? loginsFor(page) : null;
    case "LOGIN_TO_FILL": return prefs.inline ? loginToFill(page, message) : null;
    case "SAVE_CREDENTIAL_OFFER": return prefs.save ? offerSave(page, sender, message, epoch) : null;
    case "FIRST_STEP": return prefs.save ? rememberName(page, sender, message, epoch) : null;
    case "PENDING_SAVE": {
      const pending = prefs.save && await pendingFor(page, sender);
      return pending ? describe(pending) : null;
    }
    case "SAVE_PENDING": return prefs.save ? saveOnce(await pendingFor(page, sender), message) : null;
    case "CLEAR_PENDING_SAVE": {
      const pending = await pendingFor(page, sender);
      return pending && pending.id === message.id ? dismissSave(pending.id) : null;
    }
    case "OPEN_POPUP": return openPopup();
    default: return null;
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  const work = answer(message, sender);
  if (!work) return false;
  work.then((value) => sendResponse(value ?? null), () => sendResponse(null));
  return true;
});

// passw0rd extension: background script.
//
// Answers the content script, which runs next to hostile pages. For the page it is on, and
// only the top one in the tab, it can learn the usernames saved for that exact site, get
// one login the user clicked, and offer or save a login that was just typed. The site is
// always the one the browser says sent the message, never one named in it.

import { ApiError, resumeVault } from "@passw0rd/client";
import { sameSite } from "./match.js";
import {
  API_HOST, LOCK_ALARM, PENDING, SESSION_COOKIE, VAULT,
  backend, isLocal, keepVault, keptVault, listOf, readSession, sessionToken,
} from "./session.js";

/** Our own site: its password field takes the master password, never a login to save. */
const OURS = /(^|\.)usepassw0rd\.com\.?$/;
/** Long enough to land on the page after logging in, short enough not to surprise. */
const OFFER_FOR_MS = 60_000;
/** A typed login that is neither saved nor turned down is forgotten after this. */
const FORGET_AFTER_MIN = 10;
const FORGET_ALARM = "forget";
/** storage.session: the username typed on the first page of a log-in that has two. */
const FIRST_STEP = "passw0rd_first_step";

// Left behind by earlier versions.
// Already the default. Said out loud because everything depends on it.
void chrome.storage.session.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" }).catch(() => {});

chrome.runtime.onInstalled.addListener(() => chrome.storage.local.remove(["passw0rd_token", "passw0rd_multiformat_gen"]));

// Signed out, expired, or signed in to another account: the open vault goes with it. A
// login waiting to be saved stays, because signing in is often how someone gets to save it.
chrome.cookies.onChanged.addListener(async ({ cookie, removed, cause }) => {
  if (cookie.name !== SESSION_COOKIE || cookie.domain !== API_HOST) return;
  if (removed && cause === "overwrite") return; // the matching "set" event follows
  if (await isLocal()) return;
  await chrome.storage.session.remove(VAULT);
  // Whoever signs in next is asked. It must not go into their vault just by unlocking it.
  await chrome.storage.session.remove(FIRST_STEP);
  const pending = await readPending();
  if (pending?.wanted) await chrome.storage.session.set({ [PENDING]: { ...pending, wanted: false } });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === LOCK_ALARM) void chrome.storage.session.remove(VAULT);
  if (alarm.name === FORGET_ALARM) void readPending().then((pending) => pending || dismissSave());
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
    .filter((e) => sameSite(e.url, page.origin))
    .map((e) => ({ id: e.id, username: e.username || "", title: e.title || "" }));
  return { state: "open", logins };
}

async function loginToFill(page, { id, usernameOnly }) {
  const vault = await keptVault();
  const entry = vault?.entries.find((e) => e.id === id && sameSite(e.url, page.origin));
  if (!entry) return null;
  await keepVault(vault); // counts as use
  return { username: entry.username || "", password: usernameOnly ? "" : entry.password || "" };
}

// --- saving ------------------------------------------------------------------------------

const readPending = async () => {
  const pending = await readSession(PENDING);
  return pending && Date.now() - pending.at < FORGET_AFTER_MIN * 60_000 ? pending : null;
};

/** The saved login a typed one belongs to. Change-password pages do not say whose it is. */
function savedLogin(entries, pending) {
  const here = entries.filter((e) => sameSite(e.url, pending.url));
  return here.find((e) => (e.username || "") === pending.username) ?? (pending.username === "" && here.length === 1 ? here[0] : undefined);
}

async function describe(pending) {
  const old = savedLogin((await keptVault())?.entries ?? [], pending);
  return { id: pending.id, hostname: pending.hostname, username: pending.username || old?.username || "", update: !!old };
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


async function rememberName(page, sender, { username }) {
  if (!sender.tab.active) return;
  await chrome.storage.session.set({
    [FIRST_STEP]: { tabId: sender.tab.id, url: page.origin, username: String(username ?? "").slice(0, 500), at: Date.now() },
  });
}

async function nameFor(page, sender) {
  const step = await readSession(FIRST_STEP);
  const fresh = step && step.tabId === sender.tab.id && Date.now() - step.at < 5 * 60_000 && related(step.url, page.origin);
  return fresh ? step.username : "";
}

/** `quiet` is for a password that was just made: keep it safe, and ask once it is used. */
async function offerSave(page, sender, message) {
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
  await chrome.storage.session.set({ [PENDING]: pending });
  await chrome.alarms.create(FORGET_ALARM, { delayInMinutes: FORGET_AFTER_MIN });
  await badge("SAVE");
  if (message.quiet) return null;
  await chrome.storage.session.remove(FIRST_STEP);
  return describe(pending);
}

/** What this tab may save: its own login, for a little while, on the site it was typed on. */
async function pendingFor(page, sender) {
  const pending = await readPending();
  if (!pending || pending.tabId !== sender.tab.id || Date.now() - pending.at > OFFER_FOR_MS) return null;
  return related(pending.url, page.origin) ? pending : null;
}

/** Leaves alone a newer one from another tab. */
async function dismissSave(id) {
  if (id !== undefined && (await readSession(PENDING))?.id !== id) return;
  await chrome.storage.session.remove(PENDING);
  await badge("");
}

/** `update` is what the question said would happen. */
async function save(pending, update) {
  const kept = await keptVault();
  if (!kept) {
    // The popup finishes this once the vault is open.
    if ((await readPending())?.id === pending.id) await chrome.storage.session.set({ [PENDING]: { ...pending, wanted: true } });
    return { locked: true, opened: await openPopup() };
  }
  try {
    // Read it again first: the website may have changed it since.
    const vault = await resumeVault(await backend(), kept.keys);
    const items = vault.items();
    const old = savedLogin(items.map((i) => ({ id: i.id, ...i.entry })), pending);
    if (old && !update) {
      // Never replace a password without having said so. Locked, we could not know.
      if ((await readPending())?.id === pending.id) await chrome.storage.session.set({ [PENDING]: { ...pending, wanted: false } });
      return { changed: { id: pending.id, hostname: pending.hostname, username: old.username || "", update: true } };
    }
    if (old) {
      const { entry } = items.find((i) => i.id === old.id);
      const url = /^http:/i.test(entry.url) && pending.url.startsWith("https:") ? pending.url : entry.url;
      await vault.update(old.id, { ...entry, url, password: pending.password });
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
    // It may have been locked, or another account signed in, while this was on its way.
    if ((await keptVault())?.keys.tag === kept.keys.tag) await keepVault({ entries: listOf(vault), keys: kept.keys });
    await dismissSave(pending.id);
    return { saved: true, update: !!old };
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) return { error: "You are signed out. Sign in at usepassw0rd.com, then save it from the toolbar." };
    return { error: err?.message || "Could not save this login." };
  }
}

/** One at a time, and once each: a second click gets the answer to the first. */
let queue = Promise.resolve();
const saving = new Map();
function saveOnce(pending, update) {
  if (!pending) return Promise.resolve({ error: "Open passw0rd in your toolbar to save this login." });
  if (!saving.has(pending.id)) {
    const work = queue.then(() => save(pending, update === true)).finally(() => saving.delete(pending.id));
    queue = work.catch(() => {});
    saving.set(pending.id, work);
  }
  return saving.get(pending.id);
}

// --- messages ----------------------------------------------------------------------------

function answer(message, sender) {
  if (sender.url?.startsWith(chrome.runtime.getURL(""))) {
    // Our own popup.
    if (message?.type === "SAVE_PENDING") return readPending().then((pending) => saveOnce(pending, message.update));
    if (message?.type === "DESCRIBE_PENDING") return readPending().then((pending) => pending && describe(pending).then((said) => ({ ...said, wanted: pending.wanted === true })));
    if (message?.type === "CLEAR_PENDING_SAVE") return dismissSave(message.id);
    return null;
  }
  const page = pageOf(sender);
  if (!page) return null;
  switch (message?.type) {
    case "LOGINS_FOR_PAGE": return loginsFor(page);
    case "LOGIN_TO_FILL": return loginToFill(page, message);
    case "SAVE_CREDENTIAL_OFFER": return offerSave(page, sender, message);
    case "FIRST_STEP": return rememberName(page, sender, message);
    case "PENDING_SAVE": return pendingFor(page, sender).then((pending) => pending && describe(pending));
    case "SAVE_PENDING": return pendingFor(page, sender).then((pending) => saveOnce(pending, message.update));
    case "CLEAR_PENDING_SAVE": return pendingFor(page, sender).then((pending) => pending && dismissSave(pending.id));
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

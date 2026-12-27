// passw0rd extension: popup.
//
// Crypto and vault logic live in @passw0rd/crypto and @passw0rd/client (bundled by
// build.mjs). This is the only part of the extension that sees the master password. Saving
// is done by background.js, for this popup and for the question shown after a login.

import { VaultManager, isFirstRun } from "@passw0rd/client";
import { sameSite, siteOf } from "./match.js";
import {
  LOCAL_MODE, VAULT,
  api, backend, endSessionCookie, isLocal, keepVault, keptVault, listOf, sessionToken,
} from "./session.js";

const $ = (id) => document.getElementById(id);
const show = (id, on) => {
  $(id).style.display = on ? "" : "none";
};

let entries = []; // decrypted, for the list
let manager = null; // VaultManager, while this popup is unlocking
let pendingNewVault = null; // { confirm } while asking to create a vault
let tab = null;

// --- views -----------------------------------------------------------------------------

function showView(id) {
  for (const view of document.querySelectorAll(".view")) show(view.id, view.id === id);
}

async function showUnlock(reason) {
  const local = await isLocal();
  showView("unlock-view");
  $("unlock-description").textContent =
    reason ?? (local ? "Vault on this device. Enter its master password." : "Enter your master password to unlock.");
  $("sign-out-btn").textContent = local ? "Leave local mode" : "Sign out";
  $("master-password-input").value = "";
  $("master-password-input").focus();
}

async function showVault() {
  showView("vault-view");
  $("search-input").value = "";
  render();
  await renderPending();
  $("search-input").focus();
}

function showError(message) {
  $("unlock-error").textContent = message;
  show("unlock-error", !!message);
}

// --- unlocking -------------------------------------------------------------------------

/** "opened", or "confirm-new" when nothing matches and creating a vault needs a yes. */
async function unlock(password, onProgress) {
  manager ??= new VaultManager(await backend(), { keepKeys: true });
  const plan = await manager.plan(password, onProgress);
  if (plan.kind === "already-open") await opened(plan.vault);
  else if (plan.kind === "open") await opened(await plan.open());
  else {
    // Also asked the first time: a typo here would lock everything saved after it.
    $("confirm-new-text").textContent = (await isFirstRun(manager.backend))
      ? "This creates your vault. Enter the master password once more. Nobody can reset it if you forget it."
      : "No vault matches this master password. If you meant to open an existing vault, cancel and check for typos. Otherwise enter it again to create a new, separate vault.";
    pendingNewVault = {
      confirm: async () => opened(await plan.create()),
    };
    return "confirm-new";
  }
  return "opened";
}

async function opened(vault) {
  entries = listOf(vault);
  await keepVault({ entries, keys: await vault.exportKeys() });
  await showVault();
  // They pressed Save on a page and were sent here to unlock.
  if (pending?.wanted) await savePending();
}

async function lock() {
  manager?.lockAll();
  manager = null;
  pendingNewVault = null;
  entries = [];
  await chrome.storage.session.remove(VAULT);
}

async function signOut() {
  await lock();
  await chrome.runtime.sendMessage({ type: "CLEAR_PENDING_SAVE" });
  if (await isLocal()) {
    await chrome.storage.local.remove(LOCAL_MODE); // the vault itself stays
  } else {
    // Ends the session for the website too: it is the same one.
    await api.logout().catch(() => {});
    await endSessionCookie();
  }
  showView("login-view");
}

// --- the list --------------------------------------------------------------------------

function element(tag, className, text) {
  const el = document.createElement(tag);
  el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function button(className, text, label, onClick) {
  const el = element("button", className, text);
  el.type = "button";
  el.title = label;
  el.setAttribute("aria-label", label);
  el.addEventListener("click", () => onClick(el));
  return el;
}

function render() {
  const query = $("search-input").value.trim().toLowerCase();
  const here = (e) => sameSite(e.url, tab?.url);
  const shown = entries
    .filter((e) => !query || [e.title, e.username, e.url].some((v) => (v || "").toLowerCase().includes(query)))
    .sort((a, b) => here(b) - here(a));

  const list = $("entries-list");
  list.replaceChildren();
  if (shown.length === 0) {
    const text = entries.length === 0 ? "No passwords yet. Log in on a site to save one." : "No passwords match.";
    list.append(element("p", "empty-state", text));
    return;
  }
  for (const entry of shown) {
    const item = element("div", here(entry) ? "entry-item entry-here" : "entry-item");
    const info = element("div", "entry-info");
    info.append(element("div", "entry-title", entry.title || "Untitled"), element("div", "entry-username", entry.username || ""));
    const actions = element("div", "entry-actions");
    actions.append(
      button("entry-copy", "User", "Copy username", (el) => copy(entry.username, el)),
      button("entry-copy", "Pass", "Copy password", (el) => copy(entry.password, el)),
      button("entry-fill", "Fill", "Fill into this page", (el) => fill(entry, el)),
    );
    item.append(info, actions);
    list.append(item);
  }
}

async function copy(text, el) {
  await navigator.clipboard.writeText(text || "");
  flash(el, "✓");
}

function flash(el, text) {
  const before = el.dataset.label ?? el.textContent;
  el.dataset.label = before;
  el.textContent = text;
  setTimeout(() => {
    el.textContent = before;
  }, 1500);
}

function note(message) {
  $("fill-note").textContent = message;
  show("fill-note", !!message);
}

/** Fills the page. A site the entry was not saved for takes a second, informed click. */
async function fill(entry, el) {
  const page = siteOf(tab?.url);
  if (!page) return note("There is nothing to fill on this page.");
  if (!sameSite(entry.url, tab.url) && el.dataset.confirmed !== page.origin) {
    el.dataset.confirmed = page.origin;
    el.textContent = "Fill anyway";
    const saved = siteOf(entry.url);
    return note(
      saved?.protocol === "https:" && page.protocol === "http:"
        ? `${page.hostname} is not using a secure connection, so others on the network could read what you fill in.`
        : `This page is ${page.hostname}. ${saved ? `The entry is for ${saved.hostname}.` : "The entry has no website saved."}`,
    );
  }
  try {
    const res = await chrome.tabs.sendMessage(
      tab.id,
      { type: "FILL_CREDENTIALS", origin: page.origin, username: entry.username || "", password: entry.password || "" },
      { frameId: 0 },
    );
    if (res?.success) window.close();
    else note("No password field found on this page.");
  } catch {
    note("Reload the page, then try again.");
  }
}

// --- saving a login that was just typed --------------------------------------------------

let pending = null; // { id, hostname, username, update, wanted }, as background.js sees it

async function renderPending() {
  pending = await chrome.runtime.sendMessage({ type: "DESCRIBE_PENDING" });
  show("save-prompt", !!pending);
  if (!pending) return;
  $("save-prompt-text").textContent =
    `${pending.update ? "Update the password" : "Save password"} for ${pending.hostname}${pending.username ? ` as ${pending.username}` : ""}?`;
  $("save-prompt-save-btn").textContent = pending.update ? "Update" : "Save";
}

async function savePending() {
  if (!pending) return;
  const { hostname, update } = pending;
  const btn = $("save-prompt-save-btn");
  btn.disabled = true;
  // After an unlock only what the page said counts, and it could not know about an update.
  const result = await chrome.runtime.sendMessage({ type: "SAVE_PENDING", update: update && !pending.wanted });
  btn.disabled = false;
  if (result?.locked) return showUnlock(`Enter your master password to save the login for ${hostname}.`);
  if (result?.changed) return renderPending();
  if (!result?.saved) return note(result?.error || "Could not save this login.");
  entries = (await keptVault())?.entries ?? entries;
  await showVault();
  note(`${result.update ? "Updated the password" : "Saved the login"} for ${hostname}.`);
}

// --- start -----------------------------------------------------------------------------

function progressText(p) {
  if (p.phase === "migrating") return `Upgrading entries ${p.done}/${p.total}...`;
  return p.phase === "loading" ? "Loading vault..." : "Unlocking...";
}

function hideConfirmNew() {
  pendingNewVault = null;
  show("confirm-new", false);
  $("confirm-new-input").value = "";
  show("unlock-form", true);
}

async function init() {
  $("use-local-btn").addEventListener("click", async () => {
    await chrome.storage.local.set({ [LOCAL_MODE]: "true" });
    await showUnlock();
  });

  $("unlock-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const password = $("master-password-input").value;
    if (password.length < 12) return showError("Master passwords have at least 12 characters.");
    showError("");
    const btn = $("unlock-btn");
    btn.disabled = true;
    try {
      const outcome = await unlock(password, (p) => {
        btn.textContent = progressText(p);
      });
      if (outcome === "opened") return;
      show("unlock-form", false);
      show("confirm-new", true);
      $("confirm-new-input").focus();
    } catch (err) {
      if (err.status === 401) showView("login-view");
      else showError(err.message || "Could not unlock the vault.");
    } finally {
      btn.disabled = false;
      btn.textContent = "Unlock";
    }
  });

  $("confirm-new-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!pendingNewVault) return;
    if ($("confirm-new-input").value !== $("master-password-input").value) {
      return showError("The password you typed does not match.");
    }
    showError("");
    try {
      await pendingNewVault.confirm();
      hideConfirmNew();
    } catch (err) {
      showError(err.message || "Could not create the vault.");
    }
  });
  $("confirm-new-cancel").addEventListener("click", () => {
    hideConfirmNew();
    showError("");
    $("master-password-input").focus();
  });

  $("search-input").addEventListener("input", render);
  $("save-prompt-save-btn").addEventListener("click", savePending);
  $("save-prompt-dismiss-btn").addEventListener("click", async () => {
    await chrome.runtime.sendMessage({ type: "CLEAR_PENDING_SAVE", id: pending?.id });
    show("save-prompt", false);
  });
  $("lock-btn").addEventListener("click", async () => {
    await lock();
    await showUnlock();
  });
  $("sign-out-btn").addEventListener("click", signOut);

  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  if (!(await isLocal()) && !(await sessionToken())) return showView("login-view");
  const cached = await keptVault();
  if (!cached) return showUnlock();
  entries = cached.entries;
  await keepVault(cached); // counts as use
  await showVault();
}

init();

// passw0rd extension: popup.
//
// Crypto and vault logic live in @passw0rd/crypto and @passw0rd/client (bundled by
// build.mjs). This is the only part of the extension that sees the master password. Saving
// is done by background.js, for this popup and for the question shown after a login.

import "./wallet.js";
import { VaultManager, isFirstRun } from "@passw0rd/client";
import { preferences } from "./preferences.js";
import { sameSite, siteOf } from "./match.js";
import {
  EPOCH, LOCAL_MODE, VAULT,
  account, activateVault, addVault, api, backend, endSessionCookie, freshLogin, isLocal,
  isLogin, keepVault, keptVault, lockEpoch, lockVault, openVaults, refreshVault, sessionToken,
} from "./session.js";

const $ = (id) => document.getElementById(id);
const show = (id, on) => {
  $(id).style.display = on ? "" : "none";
};

let entries = []; // decrypted, for the list
let activeId = null; // session-scoped vault handle. No keys are retained by the UI.
let pendingNewVault = null; // { confirm } while asking to create a vault
let tab = null;

// --- views -----------------------------------------------------------------------------

function showView(id) {
  show("wallet-btn", id === "vault-view");
  for (const view of document.querySelectorAll("#app > .view")) show(view.id, view.id === id);
}

function forgetView() {
  show("wallet-btn", false);
  activeId = null;
  entries = [];
  pending = null;
  $("entries-list").replaceChildren();
  $("search-input").value = "";
  $("save-prompt-text").textContent = "";
  $("active-vault").replaceChildren();
  $("save-vault").replaceChildren();
  $("master-password-input").value = "";
  hideConfirmNew();
  showError("");
  note("");
}

async function showUnlock(reason) {
  forgetView();
  const local = await isLocal();
  if (!local && !(await sessionToken())) return showView("login-view");
  showView("unlock-view");
  show("back-btn", !!await keptVault());
  $("unlock-description").textContent =
    reason ?? (local ? "Vault on this device. Enter its master password." : "Enter your master password to unlock.");
  $("sign-out-btn").textContent = local ? "Leave local mode" : "Sign out";
  $("master-password-input").focus();
}

function setOptions(id, vaults, selected) {
  const select = $(id);
  select.replaceChildren(...vaults.map((v) => new Option(`Vault ${v.index}`, v.openedId)));
  select.value = selected;
}

function display(cached, target) {
  activeId = cached.openedId;
  entries = cached.entries.filter(isLogin);
  const vaults = openVaults(cached).sort((a, b) => a.index - b.index);
  const multiple = vaults.length > 1;
  setOptions("active-vault", vaults, activeId);
  setOptions("save-vault", vaults, vaults.some((v) => v.openedId === target) ? target : activeId);
  show("save-destination", multiple);
  show("lock-all-btn", multiple);
  $("lock-btn").textContent = multiple ? "Lock this vault" : "Lock";
  $("sync-status").textContent = cached.owner === "local"
    ? "On this device only"
    : `Last synced ${new Date(cached.syncedAt).toLocaleTimeString()}`;
  render();
}

async function showVault(target) {
  const cached = await keptVault();
  if (!cached) return showUnlock();
  forgetView();
  display(cached, target);
  showView("vault-view");
  await renderPending();
  $("search-input").focus();
}

async function refresh() {
  const requested = activeId;
  const cached = await keptVault();
  if (!requested || requested !== activeId) return;
  if (!cached || cached.openedId !== activeId) return showVault();
  const button = $("refresh-btn");
  if (button.disabled) return;
  button.disabled = true;
  note("");
  $("sync-status").textContent = "Refreshing…";
  try {
    const fresh = await refreshVault(cached);
    if (activeId !== requested) return;
    if (!fresh) return showVault();
    display(fresh, $("save-vault").value);
    await renderPending();
  } catch (err) {
    if (cached.openedId !== activeId) return;
    $("sync-status").textContent = "Refresh failed";
    note(err.status === 401 ? "Your session expired. Sign in again." : "Showing saved data. Check your connection and refresh before filling.");
    if (err.status === 401) await lockVault();
  } finally {
    button.disabled = false;
  }
}

function showError(message) {
  $("unlock-error").textContent = message;
  show("unlock-error", !!message);
}

// --- unlocking -------------------------------------------------------------------------

/** "opened", or "confirm-new" when nothing matches and creating a vault needs a yes. */
async function unlock(password, onProgress) {
  const epoch = await lockEpoch();
  const owner = await account();
  const manager = new VaultManager(await backend(owner), { keepKeys: true });
  const opened = async (vault) => {
    await addVault(vault, owner, epoch);
    manager.lockAll();
    await showVault();
    if (pending?.wanted) await savePending();
  };
  const plan = await manager.plan(password, onProgress);
  if (epoch !== await lockEpoch() || owner !== await account()) throw new Error("The session changed. Unlock again.");
  if (plan.kind === "already-open") await opened(plan.vault);
  else if (plan.kind === "open") await opened(await plan.open());
  else {
    // Also asked the first time: a typo here would lock everything saved after it.
    $("confirm-new-text").textContent = (await isFirstRun(manager.backend))
      ? "This creates your vault. Enter the master password once more. Nobody can reset it if you forget it."
      : "No vault matches this master password. If you meant to open an existing vault, cancel and check for typos. Otherwise enter it again to create a new, separate vault.";
    pendingNewVault = {
      confirm: async () => {
        if (epoch !== await lockEpoch() || owner !== await account()) throw new Error("The session changed. Unlock again.");
        await opened(await plan.create());
      },
    };
    return "confirm-new";
  }
  return "opened";
}

async function signOut() {
  forgetView();
  await lockVault();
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
      button("entry-copy", "User", "Copy username", (el) => copy(entry, "username", el)),
      button("entry-copy", "Pass", "Copy password", (el) => copy(entry, "password", el)),
      button("entry-fill", "Fill", "Fill into this page", (el) => fill(entry, el)),
    );
    item.append(info, actions);
    list.append(item);
  }
}

async function selectedLogin(entry) {
  const cached = await keptVault();
  if (!cached || cached.openedId !== activeId || !entries.includes(entry)) return null;
  try {
    const latest = await freshLogin(cached, entry);
    if (latest && cached.openedId === activeId && entries.includes(entry)) return latest;
    await showVault();
    note("This login changed. Review it and choose it again.");
  } catch {
    note("Could not check for changes. Refresh and try again.");
  }
  return null;
}

async function copy(entry, field, el) {
  const login = await selectedLogin(entry);
  if (!login) return;
  await navigator.clipboard.writeText(login[field] || "");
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
  if ((await preferences(page.hostname)).blocked) return note("passw0rd is disabled on this site. Check Settings.");
  const login = await selectedLogin(entry);
  if (!login) return;
  try {
    const res = await chrome.tabs.sendMessage(
      tab.id,
      { type: "FILL_CREDENTIALS", origin: page.origin, username: login.username || "", password: login.password || "" },
      { frameId: 0 },
    );
    if (res?.success) window.close();
    else if (res?.occupied) note("Clear the existing login before filling another.");
    else note("No password field found on this page.");
  } catch {
    note("Reload the page, then try again.");
  }
}

// --- saving a login that was just typed --------------------------------------------------

let pending = null;
let promptVersion = 0;

async function renderPending() {
  const version = ++promptVersion;
  const target = $("save-vault").value;
  const btn = $("save-prompt-save-btn");
  btn.disabled = true;
  const offer = await chrome.runtime.sendMessage({ type: "DESCRIBE_PENDING", target });
  if (version !== promptVersion || !activeId || target !== $("save-vault").value) return;
  pending = offer && { ...offer, target };
  show("save-prompt", !!pending);
  $("vault-view").classList.toggle("has-prompt", !!pending);
  if (!pending) return;
  show("save-warning", pending.conflict);
  $("save-prompt-text").textContent =
    `${pending.update ? "Update the password" : "Save password"} for ${pending.hostname}${pending.username ? ` as ${pending.username}` : ""}?`;
  btn.textContent = pending.update ? "Update" : "Save";
  btn.disabled = false;
}

async function savePending() {
  if (!pending || pending.target !== $("save-vault").value) return;
  const { id, hostname, update, target, wanted } = pending;
  const btn = $("save-prompt-save-btn");
  const destination = $("save-vault");
  btn.disabled = destination.disabled = true;
  // After an unlock only what the page said counts, and it could not know about an update.
  const result = await chrome.runtime.sendMessage({ type: "SAVE_PENDING", id, target, update: update && !wanted });
  btn.disabled = destination.disabled = false;
  if (result?.locked) return showUnlock(`Enter your master password to save the login for ${hostname}.`);
  if (result?.changed) return renderPending();
  if (result?.conflict) {
    await activateVault(target);
    return showVault(target);
  }
  if (!result?.saved) return note(result?.error || "Could not save this login.");
  const label = destination.options.length > 1 ? ` in ${destination.selectedOptions[0]?.text}` : "";
  await showVault();
  note(`${result.update ? "Updated the password" : "Saved the login"} for ${hostname}${label}.`);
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
    await lockVault();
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
      if (err.status === 401) {
        forgetView();
        await lockVault();
        showView("login-view");
      }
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
    $("confirm-new-btn").disabled = true;
    try {
      await pendingNewVault.confirm();
      hideConfirmNew();
    } catch (err) {
      showError(err.message || "Could not create the vault.");
    } finally {
      $("confirm-new-btn").disabled = false;
    }
  });
  $("confirm-new-cancel").addEventListener("click", () => {
    hideConfirmNew();
    showError("");
    $("master-password-input").focus();
  });

  $("search-input").addEventListener("input", render);
  $("active-vault").addEventListener("change", async (event) => {
    const id = event.target.value;
    if (await activateVault(id)) {
      await showVault();
      await refresh();
    } else await showVault();
  });
  $("another-btn").addEventListener("click", () => showUnlock("Enter the master password of another vault. Your other vaults stay open."));
  $("back-btn").addEventListener("click", () => showVault());
  $("refresh-btn").addEventListener("click", refresh);
  $("save-vault").addEventListener("change", renderPending);
  $("save-prompt-save-btn").addEventListener("click", savePending);
  $("save-prompt-dismiss-btn").addEventListener("click", async () => {
    await chrome.runtime.sendMessage({ type: "CLEAR_PENDING_SAVE", id: pending?.id });
    await renderPending();
  });
  $("lock-btn").addEventListener("click", async () => {
    const id = activeId;
    if (!id) return;
    forgetView();
    await lockVault(id);
    await showVault();
  });
  $("lock-all-btn").addEventListener("click", async () => {
    forgetView();
    await lockVault();
    await showUnlock();
  });
  $("sign-out-btn").addEventListener("click", signOut);

  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "session") return;
    if (changes[EPOCH] && !activeId) {
      // There may be a master password or a pending creation, even with no vault open.
      forgetView();
    }
    if (!changes[VAULT]) return;
    const next = changes[VAULT].newValue;
    if (!next) {
      forgetView();
      void showUnlock();
    } else if (activeId && (next.openedId !== activeId || next.others.length + 1 !== $("active-vault").options.length)) {
      void showVault();
    }
  });
  document.addEventListener("visibilitychange", async () => {
    if (!document.hidden && activeId) {
      const cached = await keptVault();
      if (cached && Date.now() - cached.syncedAt > 30_000) await refresh();
    }
  });
  const cached = await keptVault();
  if (!cached || !await keepVault(cached)) return showUnlock();
  await showVault();
  await refresh();
}

init();

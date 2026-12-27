// passw0rd extension: content script.
//
// Under a password field it offers a saved login or a new password, and after a login it
// offers to save it. The page it runs on may be hostile: see box.js for how the interface
// is kept from it, and background.js for what this script is allowed to ask.

import "./wallet-content.js";
import { SETS, randomPassword } from "@passw0rd/crypto/generate";
import { PREFS, preferences } from "./preferences.js";
import { el, icon, openBox } from "./box.js";
import { fillFields, fillLogin, findPasswords, newPasswordFields, purposeOf, rememberPasswords, scopeOf, shown, typedFirstStep, typedLogin, usernameField, words } from "./forms.js";

const COPY = ["M9 9h11v11H9z", "M5 15H4V4h11v1"];
const MORE = ["M12 5v.01", "M12 12v.01", "M12 19v.01"];
const TICK = ["M5 13l4 4 10-10"];

// Never send typed credentials to the worker on a site where saving is off.
let settings;
async function applyPreferences() {
  settings = await preferences(location.hostname);
  if (!settings.inline) closeBox();
  if (!settings.save) {
    sending = null;
    asking?.close();
  }
}
const ready = applyPreferences();
chrome.storage.onChanged?.addListener((changes, area) => {
  if (area === "local" && changes[PREFS]) void applyPreferences();
});

/** Null when the extension was updated or removed under an open page. */
async function ask(message) {
  try {
    return (await chrome.runtime.sendMessage(message)) ?? null;
  } catch {
    return null;
  }
}

// --- one box at a time under a field ------------------------------------------------------

let open = null; // { field, box }
let finished = null; // the field they are done with, until they leave it or click it

const closeBox = () => open?.box.close();

/** Closes the box and puts the caret back, without that opening it again. */
function finish(field) {
  finished = field;
  closeBox();
  field.focus();
}

function show(field, content, label) {
  closeBox();
  const box = openBox(content, { anchor: field, label, onClose: () => open?.box === box && (open = null) });
  open = { field, box };
  return box;
}

const row = (main, sub, onClick) =>
  el("button", { class: "row", on: { click: onClick } }, el("span", { class: "main" }, main), ...(sub ? [el("span", { class: "sub" }, sub)] : []));

/** The safe way when a click looks wrong: the popup belongs to the browser, not the page. */
async function usePopup(field) {
  if (await ask({ type: "OPEN_POPUP" })) return closeBox();
  show(field, el("p", { class: "ask" }, "Click the passw0rd button in your browser's toolbar."), "passw0rd");
}

// --- logging in ---------------------------------------------------------------------------

/** False when there is nothing to offer. */
async function offerLogins(field, usernameOnly) {
  const found = await ask({ type: "LOGINS_FOR_PAGE" });
  if (!settings?.inline || !field.matches(":focus")) return true; // they moved on
  if (found?.state === "locked") {
    const box = show(field, row("Unlock passw0rd", "to fill your login", (event) => box.press(event, () => usePopup(field))), "passw0rd is locked");
    return true;
  }
  if (found?.state !== "open" || found.logins.length === 0) return false;

  const list = el("div");
  const box = show(field, list, "Saved logins");
  async function fill(id) {
    const entry = await ask({ type: "LOGIN_TO_FILL", id, snapshot: found.snapshot, usernameOnly });
    if (open?.box !== box || !settings?.inline) return;
    if (!entry) return usePopup(field);
    finish(field);
    const result = fillLogin(scopeOf(field), entry, field, usernameOnly);
    if (result.occupied) show(field, el("p", { class: "ask" }, "Clear the existing login before filling another."), "passw0rd");
  }
  for (const login of found.logins.slice(0, 5)) {
    list.append(
      row(login.username || login.title || "No username", login.title && login.title !== location.hostname && login.username ? login.title : "from passw0rd", (event) => box.press(event, () => fill(login.id), () => usePopup(field))),
    );
  }
  if (found.logins.length > 5) list.append(row(`${found.logins.length - 5} more in passw0rd`, "", (event) => box.press(event, () => usePopup(field))));
  box.place();
  return true;
}

// --- a new password -------------------------------------------------------------------------

const OPTIONS = "passw0rd_generator"; // storage.local
const DEFAULTS = { length: 20, sets: Object.keys(SETS), readable: false };
const LABELS = { uppercase: "A to Z", lowercase: "a to z", numbers: "0 to 9", symbols: "Symbols" };

async function savedOptions() {
  try {
    const saved = (await chrome.storage.local.get(OPTIONS))[OPTIONS];
    const sets = DEFAULTS.sets.filter((s) => saved?.sets?.includes(s));
    const length = Math.round(Number(saved?.length));
    return {
      length: length >= 8 && length <= 64 ? length : DEFAULTS.length,
      sets: sets.length > 0 ? sets : DEFAULTS.sets,
      readable: saved?.readable === true,
    };
  } catch {
    return { ...DEFAULTS };
  }
}

async function offerNewPassword(field) {
  const options = await savedOptions();
  if (!field.matches(":focus")) return;
  let password = randomPassword(options);

  const text = el("span", { class: "main secret" }, password);
  const note = el("span", { class: "sub", role: "status" }, "Use this new password");
  const renew = () => {
    password = randomPassword(options);
    text.textContent = password;
  };
  const changed = () => {
    renew();
    void chrome.storage?.local.set({ [OPTIONS]: options });
  };

  const use = el("button", { class: "row", "aria-label": "Use this new password", on: { click: (event) => box.press(event, onUse, covered) } }, note, text);
  const copy = el("button", { class: "tool", "aria-label": "Copy", title: "Copy", on: { click: (event) => box.press(event, onCopy, covered) } }, icon(...COPY));
  const more = el("button", { class: "tool dots", "aria-label": "More options", title: "More options", "aria-expanded": "false", on: { click: onMore } }, icon(...MORE));

  const count = el("span", {}, `${options.length} characters`);
  const length = el("input", { type: "range", min: 8, max: 64, value: options.length, "aria-label": "Length", on: { input: onLength } });
  const checks = Object.keys(LABELS).map((set) => el("input", { type: "checkbox", name: set, checked: options.sets.includes(set), on: { change: onSets } }));
  const readable = el("input", { type: "checkbox", checked: options.readable, on: { change: onReadable } });
  const panel = el(
    "div",
    { class: "more" },
    el("div", { class: "length" }, count, length),
    el("div", { class: "sets" }, ...checks.map((c) => el("label", {}, c, LABELS[c.name]))),
    el("label", {}, readable, el("span", {}, "Avoid look-alikes: ", el("span", { class: "secret" }, "0 O 1 l I"))),
    el("button", { class: "btn", on: { click: renew } }, "Make another"),
  );
  panel.style.display = "none";
  const keepOne = () => {
    for (const c of checks) c.disabled = options.sets.length === 1 && c.checked;
  };
  keepOne();

  const say = (message) => {
    note.textContent = message;
    setTimeout(() => (note.textContent = "Use this new password"), 2500);
  };
  const covered = () => say("Something on this page is in the way");
  function onUse() {
    const scope = scopeOf(field);
    const fields = newPasswordFields(scope);
    if (!fields.length || fields.some((f) => f.value)) return say("Clear the new password fields first");
    fillFields(fields.map((f) => [f, password]));
    finish(field);
    // Some sites never send a form we can see. Without this the new password could be lost.
    if (settings?.save) void ask({ type: "SAVE_CREDENTIAL_OFFER", quiet: true, username: usernameField(scope, field)?.value.trim() ?? "", password });
  }
  async function onCopy() {
    const copied = await navigator.clipboard?.writeText(password).then(() => true, () => false);
    say(copied ? "Copied" : "This page does not allow copying");
    if (!copied) return;
    copy.replaceChildren(icon(...TICK));
    setTimeout(() => copy.replaceChildren(icon(...COPY)), 2500);
  }
  function onMore() {
    const showing = panel.style.display === "none";
    panel.style.display = showing ? "" : "none";
    more.setAttribute("aria-expanded", String(showing));
    box.place();
  }
  function onLength() {
    options.length = Number(length.value);
    count.textContent = `${options.length} characters`;
    changed();
  }
  function onSets() {
    options.sets = checks.filter((c) => c.checked).map((c) => c.name);
    keepOne();
    changed();
  }
  function onReadable() {
    options.readable = readable.checked;
    changed();
  }

  const box = show(field, el("div", {}, el("div", { class: "make" }, use, copy, more), panel), "New password");
}

// --- when to show them ------------------------------------------------------------------------

let lastField = null; // for the popup's Fill

async function offerAt(field) {
  lastField = field;
  if (!settings?.inline) return;
  if (open?.field === field) return;
  rememberPasswords(field.getRootNode());
  const purpose = purposeOf(field);
  if (!purpose) return closeBox();
  if (purpose === "new") return offerNewPassword(field);
  const offered = await offerLogins(field, purpose === "username");
  if (!offered && purpose === "maybe-new") await offerNewPassword(field);
  else if (!offered) closeBox();
}

/** The page's field an event is about. Never one of our own. */
const fieldOf = (event) => {
  const path = event.composedPath();
  return path[0] instanceof HTMLInputElement && !path.includes(open?.box.host) ? path[0] : null;
};

// Only when the user goes to a field: by clicking it, or with the keyboard just now. A page
// that moves the focus by itself could otherwise find out what is saved for it.
let keyAt = -Infinity;
document.addEventListener("keydown", (event) => {
  if (event.isTrusted && (event.key === "Tab" || event.key === "Enter")) keyAt = performance.now();
}, true);
document.addEventListener("focusin", (event) => {
  const field = fieldOf(event);
  if (!field || field === finished || performance.now() - keyAt > 1000) return;
  keyAt = -Infinity; // one key, one field
  void offerAt(field);
}, true);
document.addEventListener("click", (event) => {
  const field = fieldOf(event);
  if (field && event.isTrusted) void offerAt(field);
}, true);
document.addEventListener("pointerdown", (event) => {
  rememberPasswords();
  if (open && !event.composedPath().some((n) => n === open.field || n === open.box.host)) closeBox();
}, true);
document.addEventListener("focusout", (event) => {
  const field = fieldOf(event);
  if (field === finished) finished = null;
  if (settings?.save && event.isTrusted && field?.value && purposeOf(field) === "username") void ask({ type: "FIRST_STEP", username: field.value.trim() });
  setTimeout(() => {
    const at = document.activeElement;
    if (open && at !== open.box.host && !open.field.matches(":focus")) closeBox();
  }, 150);
}, true);
document.addEventListener("keydown", (event) => {
  if (!open || !event.isTrusted) return;
  if (event.key === "Escape") {
    event.stopPropagation();
    finish(open.field);
  } else if (event.key === "ArrowDown" && fieldOf(event) === open.field) {
    event.preventDefault();
    open.box.root.querySelector("button")?.focus();
  }
}, true);

// --- saving -------------------------------------------------------------------------------------

let asking = null;

function askToSave({ id, hostname, username, update, choose }) {
  if (!settings?.save) return;
  asking?.close();
  const problem = el("p", { class: "bad", role: "alert" });
  problem.style.display = "none";
  const yes = el("button", { class: "btn yes", on: { click: (event) => box.press(event, onSave, () => elsewhere("save")) } }, choose ? "Choose vault" : update ? "Update" : "Save");
  const no = el("button", { class: "btn", on: { click: (event) => box.press(event, onDrop, () => elsewhere("turn down")) } }, "Don't save");
  const answers = el("div", { class: "answers" }, yes, no);
  const title = el("span", {}, update ? "Update in passw0rd?" : "Save in passw0rd?");
  const close = el("button", { class: "close", "aria-label": "Close", on: { click: () => box.close() } }, "✕");
  const content = el(
    "div",
    { class: "ask" },
    el("div", { class: "top" }, title, close),
    el("span", { class: "main" }, username || hostname),
    el("span", { class: "sub" }, username ? hostname : "no username"),
    problem,
    answers,
  );
  const box = openBox(content, {
    label: "Save this login to passw0rd",
    onClose() {
      clearTimeout(timer);
      if (asking === box) asking = null;
    },
  });
  asking = box;

  let timer;
  const closeIn = (ms) => {
    clearTimeout(timer);
    timer = setTimeout(box.close, ms);
  };
  closeIn(20_000); // after that it is still in the toolbar popup
  box.host.addEventListener("mouseenter", () => clearTimeout(timer));
  box.host.addEventListener("mouseleave", () => closeIn(answers.isConnected ? 8_000 : 1_500));
  function onDrop() {
    void ask({ type: "CLEAR_PENDING_SAVE", id });
    box.close();
  }
  function say(message) {
    problem.textContent = message;
    problem.style.display = "";
  }
  const elsewhere = (what) => say(`Something on this page is in the way. Click the passw0rd icon in your toolbar to ${what} this login.`);
  async function onSave() {
    clearTimeout(timer);
    yes.textContent = "Saving…";
    const result = await ask({ type: "SAVE_PENDING", id, update });
    if (result?.changed) {
      askToSave(result.changed); // it would replace a password, and this did not say so
    } else if (result?.saved) {
      title.textContent = result.update ? "Updated" : "Saved";
      answers.remove();
      closeIn(1500);
    } else if (result?.choose || result?.locked) {
      if (result.opened) return box.close();
      answers.remove();
      say(result.choose ? "Click passw0rd in your toolbar to choose a vault." : "passw0rd is locked. Click its icon in your toolbar to unlock it and save this login.");
    } else {
      yes.textContent = "Try again";
      say(result?.error ?? "Could not save this login.");
    }
  }
}

async function offerToSave(login) {
  if (!settings?.save) return;
  closeBox();
  const offer = await ask({ type: "SAVE_CREDENTIAL_OFFER", ...login });
  if (offer) askToSave(offer);
}

document.addEventListener("submit", (event) => {
  // A page can send this event by itself, also from a tab in the background.
  if (!settings?.save || document.hidden || !(event.isTrusted || navigator.userActivation?.isActive)) return;
  const login = event.target instanceof HTMLFormElement && typedLogin(event.target);
  if (!login) return;
  sending = null;
  void offerToSave(login);
}, true);

// Many sites have no form, or send it themselves. Then a login went through when the password
// field is gone soon after a click or Enter, or the page is.
let sending = null; // { field, login, until }
const BUTTON = "button, [role=button], input[type=submit], input[type=button], input[type=image]";
const NOT_SENDING = /(cancel|close|back|show|hide|toggle|reveal|eye|visib|forgot|reset|clear|copy)|^\s*[×✕x]\s*$/;

/** The button or field that may have sent a login off, or null. */
function sender(event) {
  const path = event.composedPath();
  if (!event.isTrusted || path.includes(open?.box.host) || path.includes(asking?.host)) return null;
  if (event.type === "keydown") return event.key === "Enter" && path[0] instanceof HTMLInputElement ? path[0] : null;
  const button = path.find((n) => n instanceof Element && n.matches(BUTTON));
  if (!button || button.hasAttribute("aria-pressed") || button.hasAttribute("aria-expanded")) return null;
  if (NOT_SENDING.test(words(button)) || NOT_SENDING.test((button.value || button.textContent || "").toLowerCase())) return null;
  const form = button.closest("form");
  const other = form && button.type === "button" && form.querySelector("button:not([type]), [type=submit], [type=image]");
  return other ? null : button;
}

function mayHaveSent(event) {
  if (!settings?.save) return;
  const from = sender(event);
  if (!from) return;
  const scope = from.closest("form") ?? from.getRootNode();
  const field = passwordIn(scope) ?? (scope instanceof HTMLFormElement ? null : findPasswords().find((f) => f.value));
  const login = field && typedLogin(scopeOf(field));
  if (!login) {
    const username = typedFirstStep(scope);
    if (username) void ask({ type: "FIRST_STEP", username });
    return;
  }
  const first = !sending;
  sending = { field, login, until: performance.now() + 5_000 };
  if (first) void watchSending();
}
const passwordIn = (scope) => findPasswords(scope).find((f) => f.value);

async function watchSending() {
  while (sending && performance.now() < sending.until) {
    if (!shown(sending.field)) {
      const { login } = sending;
      sending = null;
      return offerToSave(login);
    }
    await new Promise((next) => setTimeout(next, 250));
  }
  sending = null;
}
document.addEventListener("click", mayHaveSent, true);
document.addEventListener("keydown", mayHaveSent, true);
addEventListener("pagehide", () => {
  if (sending) void ask({ type: "SAVE_CREDENTIAL_OFFER", ...sending.login });
  sending = null;
});

// The page after a login: the one that asked is gone.
void ready.then(async () => {
  if (!settings?.save) return;
  const offer = await ask({ type: "PENDING_SAVE" });
  if (offer && !asking) askToSave(offer);
});

// --- filling from the popup ---------------------------------------------------------------------

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type !== "FILL_CREDENTIALS") return;
  if (!settings || settings.blocked) return sendResponse({ success: false });
  // The tab can have moved on since the popup checked it.
  const last = lastField && shown(lastField) ? lastField : null;
  const field = (last && purposeOf(last) ? last : null) ?? findPasswords()[0];
  const here = message.origin === location.origin && field;
  sendResponse(here ? fillLogin(scopeOf(field), message, field) : { success: false });
});

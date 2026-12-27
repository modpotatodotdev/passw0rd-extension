import { keptVault, VAULT } from "./session.js";
import { preferences, PREFS } from "./preferences.js";
import { active, records, readItem, writeItem } from "./wallet-store.js";
import { cleanItem, forFill, cardFields, addressFields } from "./wallet-fields.js";

const app = document.getElementById("app");
const intro = document.getElementById("wallet-intro");
void chrome.storage.local.get(PREFS).then(items => { intro.hidden = !!items[PREFS]; });
const panel = document.createElement("section");
panel.className = "view wallet";
panel.hidden = true;
document.body.append(panel);
let owner, returnTo, generation = 0;

function el(tag, text, css) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (css) node.className = css;
  return node;
}
function notice(message) {
  const status = panel.querySelector('[role="status"]');
  if (status) status.textContent = message;
}
function button(text, run, css = "btn btn-secondary") {
  const b = el("button", text, css);
  b.type = "button";
  b.onclick = async () => {
    b.disabled = true;
    try { await run(); }
    catch { notice("Unable to finish. Reopen the wallet and try again."); }
    finally { b.disabled = false; }
  };
  return b;
}
function close() {
  generation++;
  owner = undefined;
  panel.replaceChildren();
  panel.hidden = true;
  app.style.display = "";
  returnTo?.focus();
}
function show(title, back = close) {
  const header = el("div", "", "wallet-row");
  header.append(el("h1", title), button("Back", back, "link-btn"));
  const status = el("p", "", "wallet-status");
  status.setAttribute("role", "status");
  panel.replaceChildren(header, status);
  app.style.display = "none";
  panel.hidden = false;
  header.lastChild.focus();
}
async function tabNow() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.url || !/^https?:\/\//.test(tab.url)) return null;
  return { id: tab.id, url: new URL(tab.url) };
}
function checkbox(label, checked, change) {
  const box = el("input");
  box.type = "checkbox";
  box.checked = checked;
  box.onchange = async () => {
    box.disabled = true;
    try { await change(box.checked); }
    catch { box.checked = !box.checked; notice("Could not save this choice."); }
    finally { box.disabled = false; }
  };
  const line = el("label", "", "wallet-choice");
  line.append(box, document.createTextNode(label));
  panel.append(line);
}
async function update(edit) {
  await navigator.locks.request("passw0rd-preferences", async () => {
    const prefs = await preferences();
    edit(prefs);
    await chrome.storage.local.set({ [PREFS]: prefs });
    intro.hidden = true;
  });
}
async function settings() {
  const current = ++generation;
  const tab = await tabNow();
  const p = await preferences();
  if (current !== generation) return;
  show("Settings");
  const option = (name, label) => checkbox(label, p[name], value => update(next => { next[name] = value; }));
  option("inline", "Show suggestions in login fields");
  option("save", "Offer to save logins");
  if (tab) {
    const host = tab.url.hostname;
    checkbox("Turn off on " + host, p.exceptions.includes(host), off => update(next => {
      next.exceptions = next.exceptions.filter(h => h !== host);
      if (off) next.exceptions.push(host);
    }));
  }
  panel.append(el("h2", "Wallet on this device"), el("p", "Encrypted with your vault key. Clearing extension data or uninstalling removes these items. Turning filling off keeps them.", "hint"));
  option("addresses", "Address filling");
  option("cards", "Payment card filling");
  panel.append(el("p", "Cards are added by hand. Enter your security code on the checkout page each time.", "hint"));
  const mode = el("select", "", "text-input");
  mode.setAttribute("aria-label", "Save addresses");
  for (const [value, label] of [["manual", "Add by hand"], ["ask", "Ask before saving"], ["auto", "Save with Undo"]]) {
    const o = el("option", label);
    o.value = value;
    mode.append(o);
  }
  mode.value = p.addressMode || "manual";
  mode.onchange = () => update(next => { next.addressMode = mode.value; }).catch(() => notice("Could not save this choice."));
  panel.append(el("h2", "Save addresses"), mode, el("p", "Works on compatible HTTPS forms with address filling on and one vault unlocked.", "hint"));
}

async function fill(tab, selected, kind, purpose, openedId) {
  const origin = tab.url.origin;
  async function verify() {
    const live = await tabNow();
    const p = await preferences(tab.url.hostname);
    if (owner !== openedId || live?.id !== tab.id || live.url.href !== tab.url.href || p.blocked ||
        !(kind === "card" ? p.cards : p.addresses)) throw new Error("Page changed");
    await active(openedId);
  }
  await verify();
  const port = chrome.tabs.connect(tab.id, { name: "passw0rd-wallet", frameId: 0 });
  const done = await new Promise(resolve => {
    const timer = setTimeout(() => finish(false), 4500);
    let waiting = true, finished = false;
    function finish(ok) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      port.disconnect();
      resolve(ok);
    }
    port.onDisconnect.addListener(() => { void chrome.runtime.lastError; finish(false); });
    port.onMessage.addListener(async reply => {
      if (!waiting || !reply.ready) return finish(reply.ok === true);
      waiting = false;
      try {
        const item = await readItem(openedId, selected);
        await verify();
        if (!finished && item.kind === kind) port.postMessage({ stage: "fill", origin, ...forFill(item, purpose) });
      } catch { finish(false); }
    });
    port.postMessage({ stage: "check", origin, kind, purpose });
  });
  if (owner === openedId) notice(done ? "Filled. Review the form before submitting." : "No compatible form. Check the page and try again.");
}

async function editor(kind, record) {
  const openedId = owner;
  const values = record ? await readItem(openedId, record) : {};
  if (!openedId || owner !== openedId) return;
  show((record ? "Edit " : "Add ") + kind, wallet);
  const form = el("form");
  form.autocomplete = "off";
  const fields = kind === "card" ? cardFields : addressFields;
  for (const [key, title] of fields) {
    const label = el("label", title);
    const input = el("input", "", "text-input");
    input.name = key;
    input.maxLength = 160;
    input.autocomplete = "off";
    input.spellcheck = false;
    input.value = values[key] || "";
    if (key === "cc-number") { input.inputMode = "numeric"; input.maxLength = 23; }
    label.append(input);
    form.append(label);
  }
  const save = el("button", "Save " + kind, "btn btn-primary");
  save.type = "submit";
  form.append(save);
  form.onsubmit = async e => {
    e.preventDefault();
    if (save.disabled) return;
    let item;
    try { item = cleanItem(kind, Object.fromEntries(new FormData(form))); }
    catch (err) { notice(err.message); return; }
    save.disabled = true;
    try {
      await writeItem(openedId, record, item);
      if (owner === openedId) await wallet();
    } catch { notice("Could not save. Reopen the wallet and try again."); }
    finally { save.disabled = false; }
  };
  panel.append(form);
  if (kind === "card") panel.append(el("p", "Never enter a security code here. Cards stay in this browser.", "hint"));
  if (record) panel.append(button("Delete " + kind, () => {
    show("Delete this " + kind + "?", wallet);
    panel.append(button("Delete permanently", async () => {
      await writeItem(openedId, record, null);
      if (owner === openedId) await wallet();
    }, "btn btn-primary"));
  }, "link-btn"));
  form.querySelector("input").focus();
}

async function wallet() {
  const current = ++generation;
  const cached = await keptVault();
  if (current !== generation) return;
  if (!cached) return close();
  const openedId = owner = cached.openedId;
  show("Wallet · Vault " + cached.index);
  const tab = await tabNow();
  const p = await preferences(tab?.url.hostname);
  const items = await records(openedId);
  if (current !== generation) return;
  const enabled = !!tab && tab.url.protocol === "https:" && !p.blocked;
  panel.append(el("p", "Only in this browser. Encrypted with this vault’s key.", "hint"));
  if (enabled) panel.append(el("p", "Fill on " + tab.url.origin, "wallet-origin"));
  const purpose = el("select", "", "text-input");
  purpose.setAttribute("aria-label", "Address type");
  for (const value of ["shipping", "billing"]) {
    const o = el("option", value === "shipping" ? "Shipping address" : "Billing address");
    o.value = value;
    purpose.append(o);
  }
  if (enabled && p.addresses) panel.append(purpose);
  for (const [kind, on] of [["address", p.addresses], ["card", p.cards]]) {
    const title = el("div", "", "wallet-row");
    title.append(el("h2", kind === "address" ? "Addresses" : "Payment cards"));
    if (on) title.append(button("Add " + kind, () => editor(kind), "link-btn"));
    panel.append(title);
    if (!on) panel.append(el("p", "Filling is off. Enable it in Settings.", "hint"));
    for (const { item, id, iv } of items) {
      if (item.kind !== kind) continue;
      const row = el("div", "", "wallet-row");
      const record = { id, iv };
      row.append(el("span", kind === "card" ? "•••• " + item["cc-number"].slice(-4) : item["address-line1"]));
      if (enabled && on) row.append(button("Fill", () => fill(tab, record, kind, kind === "card" ? "billing" : purpose.value, openedId), "link-btn"));
      row.append(button("Edit", () => editor(kind, record), "link-btn"));
      panel.append(row);
    }
  }
  panel.append(button("Settings", settings));
}

for (const [id, open] of [["wallet-btn", wallet], ["settings-btn", settings]]) {
  const trigger = document.getElementById(id);
  trigger.addEventListener("click", async () => {
    returnTo = trigger;
    try { await open(); }
    catch { notice("Could not open. Lock and unlock the vault again."); }
  });
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (owner && area === "session" && changes[VAULT] && changes[VAULT].newValue?.openedId !== owner) close();
});
document.addEventListener("keydown", e => { if (!panel.hidden && e.key === "Escape") close(); });

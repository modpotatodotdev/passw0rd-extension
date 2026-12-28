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
  panel.append(el("p", "Add cards by hand. You can choose to save a security code separately for each card in this browser.", "hint"));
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

async function fill(tab, selected, kind, purpose, openedId, includeCode = false) {
  const current = generation;
  const origin = tab.url.origin;
  async function verify() {
    const live = await tabNow();
    const p = await preferences(tab.url.hostname);
    if (current !== generation || owner !== openedId || live?.id !== tab.id || live.url.href !== tab.url.href || p.blocked ||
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
        if (!finished && current === generation && item.kind === kind) {
          port.postMessage({ stage: "fill", origin, includeCode, ...forFill(item, purpose, includeCode) });
        }
      } catch { finish(false); }
    });
    port.postMessage({ stage: "check", origin, kind, purpose, includeCode });
  });
  if (owner === openedId && generation === current) notice(done ? "Filled. Review the form before submitting." : "No compatible form. Check the page and try again.");
}

async function copyCard(openedId, record, field) {
  const current = generation;
  const item = await readItem(openedId, record);
  if (current !== generation || owner !== openedId || item.kind !== "card" || !item[field]) return;
  await navigator.clipboard.writeText(item[field]);
  if (current === generation) notice(field === "securityCode" ? "Security code copied." : "Card number copied.");
}

function codeChoice(form, hasCode) {
  const choice = el("label", "", "wallet-choice");
  const optIn = el("input");
  optIn.type = "checkbox";
  optIn.checked = hasCode;
  choice.append(optIn, document.createTextNode("Save security code on this device"));
  const label = el("label", "Security code");
  const code = el("input", "", "text-input");
  code.type = "password";
  code.inputMode = "numeric";
  code.autocomplete = "off";
  code.placeholder = hasCode ? "Leave blank to keep the saved code" : "3 or 4 digits";
  code.spellcheck = false;
  label.append(code);
  const hint = el("p", "", "hint");
  function update() {
    code.value = "";
    label.hidden = code.disabled = !optIn.checked;
    hint.textContent = !optIn.checked && hasCode ? "Saving will remove the security code." :
      "Encrypted in this browser only. Your clipboard may sync copied values.";
  }
  update();
  optIn.onchange = update;
  form.append(choice, label, hint);
  return code;
}

async function editor(kind, record) {
  const openedId = owner;
  const values = record ? await readItem(openedId, record) : {};
  const hasCode = !!values.securityCode;
  delete values.securityCode;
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
  const code = kind === "card" ? codeChoice(form, hasCode) : null;
  const save = el("button", "Save " + kind, "btn btn-primary");
  save.type = "submit";
  form.append(save);
  form.onsubmit = async e => {
    e.preventDefault();
    if (save.disabled) return;
    save.disabled = true;
    try {
      const input = Object.fromEntries(new FormData(form));
      if (code && !code.disabled) {
        input.securityCode = code.value;
        if (!code.value && hasCode && input["cc-number"].replace(/[ -]/g, "") === values["cc-number"]) {
          // A saved code never goes into the editor DOM. Re-read the original
          // record only if the user kept both the card number and the opt-in.
          input.securityCode = (await readItem(openedId, record)).securityCode;
        }
      }
      let item;
      try { item = cleanItem(kind, input); }
      catch (err) { notice(err.message); return; }
      await writeItem(openedId, record, item);
      if (owner === openedId) await wallet();
    } catch { notice("Could not save. Reopen the wallet and try again."); }
    finally { save.disabled = false; }
  };
  panel.append(form);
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
      row.append(el("span", kind === "card" ? "•••• " + item.lastFour : item["address-line1"]));
      if (enabled && on) row.append(button("Fill", () => fill(tab, record, kind, kind === "card" ? "billing" : purpose.value, openedId), "link-btn"));
      if (enabled && on && item.hasCode) row.append(button("Fill with code", () => fill(tab, record, kind, "billing", openedId, true), "link-btn"));
      row.append(button("Edit", () => editor(kind, record), "link-btn"));
      if (kind === "card") {
        const card = el("div", "", "wallet-card");
        const actions = el("div", "", "wallet-copy");
        actions.append(button("Copy number", () => copyCard(openedId, record, "cc-number"), "link-btn"));
        if (item.hasCode) actions.append(button("Copy security code", () => copyCard(openedId, record, "securityCode"), "link-btn"));
        card.append(row, actions);
        panel.append(card);
      } else panel.append(row);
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

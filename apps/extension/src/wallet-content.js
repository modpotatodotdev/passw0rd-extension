import { PREFS, preferences } from "./preferences.js";
import { el, openBox } from "./box.js";
import { addressFields, cardFields } from "./wallet-fields.js";

const get = (el, name) => Element.prototype.getAttribute.call(el, name);
const visible = el => {
  const r = el.getBoundingClientRect();
  return el.isConnected && r.height > 2 && r.width > 2 && r.right > 0 && r.left < innerWidth &&
    r.bottom > 0 && r.top < innerHeight &&
    el.checkVisibility({ opacityProperty: true, visibilityProperty: true, checkOpacity: true, checkVisibilityCSS: true }) &&
    !el.closest('[hidden],[inert],[aria-hidden="true"]') && !el.matches(":disabled,[readonly]");
};
const sameAction = form => {
  try {
    return new URL(get(form, "action") || location.href, document.baseURI).origin === location.origin &&
      ![...document.querySelectorAll("[formaction], [formmethod]")].some(node => node.form === form);
  } catch { return false; }
};

function codeTarget(field, tokens, hints) {
  if (!(field instanceof HTMLInputElement) || !["text", "tel", "password"].includes(field.type)) return false;
  if (!/^(?:section-\S+ )?(?:billing )?cc-csc$/.test(tokens.join(" "))) return false;
  if (/password|passcode|onetime|otp|pin|cardnumber|ccnum|postal|zipcode|username/i.test(hints)) return false;
  // A code must be visible and reachable in this document, even when a
  // checkout overlays the original form with another payment widget.
  const r = field.getBoundingClientRect();
  return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === field;
}

function targets(kind, purpose, includeCode) {
  if (includeCode && (kind !== "card" || purpose !== "billing")) return null;
  const names = new Set((kind === "card" ? cardFields : addressFields).map(([key]) => key));
  if (kind === "card") { names.add("cc-exp-month"); names.add("cc-exp-year"); }
  else names.add("street-address");
  if (includeCode) names.add("cc-csc");
  const found = [];
  for (const form of document.querySelectorAll("form")) {
    if (!sameAction(form)) continue;
    // A GET submission can leave the card number in history and access logs.
    if (kind === "card" && get(form, "method")?.toLowerCase() !== "post") continue;
    const fields = new Map();
    for (const f of Element.prototype.querySelectorAll.call(form, 'input[autocomplete],textarea[autocomplete],select[autocomplete]')) {
      if (f.form !== form || !visible(f)) continue;
      const tokens = get(f, "autocomplete").trim().toLowerCase().split(/\s+/);
      const key = tokens.at(-1);
      if (!names.has(key) || tokens.some(t => t === "billing" || t === "shipping") && !tokens.includes(purpose)) continue;
      if (key !== "cc-csc" && f instanceof HTMLInputElement && !["text","email","tel","number"].includes(f.type)) continue;
      if (key === "cc-number" && !(f instanceof HTMLInputElement)) continue;
      if (tokens.slice(0, -1).some(t => !/^section-.+|^(shipping|billing|home|work|mobile)$/.test(t))) continue;
      const label = [...(f.labels ?? [])].map(l => l.textContent).join(" ");
      const hints = [get(f, "id"), get(f, "name"), get(f, "placeholder"), get(f, "aria-label"), label].join(" ").replace(/[^a-z0-9]/gi, "");
      if (key === "cc-csc") {
        if (!codeTarget(f, tokens, hints)) return null;
      } else if (/cvv|cvc|cvn|cav2|cardverification|securitycode|cardpin|cardcode|password|onetimecode/i.test(hints)) continue;
      if (kind === "address" && /cardnumber|ccnum|ccsecurity/i.test(hints)) continue;
      if (fields.has(key)) return null;
      fields.set(key, f);
    }
    if (kind === "card" ? fields.has("cc-number") : fields.has("address-line1") || fields.has("street-address")) {
      found.push({ fields, form });
    }
  }
  if (found.length !== 1) return null;
  if (includeCode) {
    const { fields } = found[0];
    const code = fields.get("cc-csc");
    const section = f => get(f, "autocomplete").trim().toLowerCase().split(/\s+/).find(t => t.startsWith("section-"));
    if (!code || section(code) !== section(fields.get("cc-number"))) return null;
  }
  return found[0];
}

function fill({ fields, form }, data) {
  const planned = [];
  for (const [name, f] of fields) {
    let value = data[name];
    if (!value) continue;
    if (name === "cc-exp-year" && f.maxLength === 2) value = value.slice(-2);
    if (f instanceof HTMLSelectElement) {
      const choice = [...f.options].find(o => !o.disabled && [o.value, o.label].some(v => v.toLowerCase() === value.toLowerCase()));
      if (!choice || (f.value && f.value !== choice.value)) continue;
      value = choice.value;
    } else if ((f.maxLength >= 0 && value.length > f.maxLength) ||
        (name === "cc-csc" && f.minLength > value.length) || (f.value && f.value !== value)) return false;
    planned.push([f, value]);
  }
  if (!planned.length || !sameAction(form) || (data.kind === "card" && !planned.some(([f]) => f === fields.get("cc-number")))) return false;
  // Set values before dispatching events so handlers cannot redirect the next field.
  for (const [f, value] of planned) {
    const proto = f instanceof HTMLInputElement ? HTMLInputElement.prototype :
      f instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLTextAreaElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(f, value);
  }
  for (const [f] of planned) {
    f.dispatchEvent(new Event("input", { bubbles: true }));
    f.dispatchEvent(new Event("change", { bubbles: true }));
  }
  return true;
}

// A port pins the response to this document, even if the tab navigates mid-request.
chrome.runtime.onConnect?.addListener(port => {
  if (port.name !== "passw0rd-wallet" || port.sender?.id !== chrome.runtime.id ||
      port.sender.url !== chrome.runtime.getURL("popup.html")) return;
  let request;
  const eligible = () => window.top === window && location.protocol === "https:" &&
    window.origin === location.origin && !document.hidden;
  port.onMessage.addListener(async message => {
    try {
      if (!eligible() || message.origin !== location.origin) return port.postMessage({ ok: false });
      const p = await preferences(location.hostname);
      if (p.blocked || !(message.kind === "card" ? p.cards : p.addresses)) return port.postMessage({ ok: false });
      const match = targets(message.kind, message.purpose, message.includeCode);
      if (!match || !eligible()) return port.postMessage({ ok: false });
      if (message.stage === "check" && !request) {
        request = { ...message, ...match, at: performance.now() };
        return port.postMessage({ ready: true });
      }
      const previous = request;
      request = null;
      if (message.stage !== "fill" || !previous || previous.form !== match.form ||
          previous.purpose !== message.purpose || previous.kind !== message.kind ||
          previous.includeCode !== message.includeCode || message.includeCode !== !!message["cc-csc"] ||
          previous.fields.size !== match.fields.size || performance.now() - previous.at > 4000 ||
          [...previous.fields].some(([key, el]) => match.fields.get(key) !== el)) return port.postMessage({ ok: false });
      port.postMessage({ ok: fill(match, message) });
    } catch { try { port.disconnect(); } catch {} }
  });
});

// Address capture is off by default. Only read fields the user actually edited.
// Ignore payment and password forms entirely, including fields associated by form=.
const edited = new WeakMap();
let canOffer = false, prompt;
function address(action, data) {
  return chrome.runtime.sendMessage({ type: "ADDRESS", action, ...data }).catch(() => null);
}
function showOffer(offer) {
  if (!offer || !canOffer || document.hidden) return;
  prompt?.close();
  const title = el("span", { class: "main" }, offer.saved ? "Address saved on this device" : "Save this address on this device?");
  const answer = (label, action) => el("button", { class: "btn", on: { click: e => box.press(e, async () => {
    const result = await address(action, { id: offer.id });
    if (result?.done || action === "dismiss") box.close();
    else title.textContent = "Open your wallet to check this address.";
  }) } }, label);
  const actions = el("div", { class: "answers" }, offer.saved ? answer("Undo", "undo") : answer("Save", "save"), answer("Dismiss", "dismiss"));
  let timer;
  const box = openBox(el("div", { class: "ask" }, title, actions), { label: "passw0rd address", onClose: () => clearTimeout(timer) });
  timer = setTimeout(box.close, 20_000);
  prompt = box;
}
async function configure() {
  const p = await preferences(location.hostname);
  canOffer = window.top === window && location.protocol === "https:" && window.origin === location.origin &&
    !p.blocked && p.addresses && ["ask", "auto"].includes(p.addressMode);
  if (!canOffer) prompt?.close();
}
void configure().then(async () => {
  if (canOffer) showOffer(await address("check"));
});
chrome.storage.onChanged?.addListener((changes, area) => {
  if (area === "local" && changes[PREFS]) void configure();
});
document.addEventListener("input", event => {
  if (!canOffer || !event.isTrusted || document.hidden) return;
  const f = event.target;
  if (!(f instanceof HTMLInputElement || f instanceof HTMLTextAreaElement || f instanceof HTMLSelectElement)) return;
  if (f instanceof HTMLInputElement && !["text", "email", "tel"].includes(f.type)) return;
  const token = get(f, "autocomplete")?.trim().toLowerCase().split(/\s+/).at(-1);
  if (!addressFields.some(([k]) => k === token) || !visible(f)) return;
  edited.set(f, { token, form: f.form });
}, true);
document.addEventListener("submit", e => {
  if (!canOffer || !e.isTrusted || document.hidden || !navigator.userActivation?.isActive) return;
  const form = e.target;
  if (!(form instanceof HTMLFormElement) || !sameAction(form)) return;
  if ([...document.querySelectorAll('input[type="password"],[autocomplete*="cc-" i]')].some(f => f.form === form)) return;
  const match = targets("address", "shipping");
  if (match?.form !== form) return;
  const fields = {};
  for (const [key, f] of match.fields) {
    if (edited.get(f)?.token === key && edited.get(f).form === form) fields[key] = f.value;
  }
  if (!fields["address-line1"] || !fields["address-level2"]) return;
  void address("offer", { fields }).then(showOffer);
}, true);

// A submitted address can only be saved in a single, already unlocked vault.
// Pending offers are encrypted in session storage and scoped to this tab and origin.
import { encryptEntry, decryptEntry, importKeys } from "@passw0rd/crypto";
import { keptVault, readSession, VAULT } from "./session.js";
import { PREFS } from "./preferences.js";
import { cleanItem } from "./wallet-fields.js";
import { records, writeItem } from "./wallet-store.js";

const PENDING = "passw0rd_address_offer";
const summary = offer => ({ id: offer.id, saved: !!offer.saved });
chrome.storage.onChanged.addListener((changes, area) => {
  if ((area === "session" && changes[VAULT] &&
      (changes[VAULT].oldValue?.openedId !== changes[VAULT].newValue?.openedId || changes[VAULT].newValue?.others.length)) ||
      (area === "local" && changes[PREFS])) void chrome.storage.session.remove(PENDING);
});
chrome.alarms.onAlarm.addListener(async ({ name }) => {
  if (name === PENDING && (await readSession(PENDING))?.until <= Date.now()) await chrome.storage.session.remove(PENDING);
});

export async function addressAction(message, page, sender, prefs) {
  if (page.protocol !== "https:" || !sender.tab.active || !prefs.addresses ||
      !["ask", "auto"].includes(prefs.addressMode)) return null;
  return navigator.locks.request("passw0rd-address-offer", async () => {
    const vault = await keptVault();
    if (!vault || vault.others.length) return null;
    const { openedId } = vault;
    const tab = sender.tab.id;
    const origin = page.origin;
    const pending = await readSession(PENDING);
    if (message.action === "offer") {
      const item = cleanItem("address", message.fields);
      const all = await records(openedId);
      if (all.length >= 100 || all.some(row => JSON.stringify(row.item) === JSON.stringify(item))) return null;
      const offer = { id: crypto.randomUUID(), tab, origin, openedId, until: Date.now() + 45_000 };
      if (prefs.addressMode === "auto") offer.saved = await writeItem(openedId, null, item);
      else offer.blob = await encryptEntry(await importKeys(vault.keys), "address-offer:" + offer.id, item);
      await chrome.storage.session.set({ [PENDING]: offer });
      await chrome.alarms.create(PENDING, { when: offer.until });
      return summary(offer);
    }
    if (!pending || pending.openedId !== openedId || pending.tab !== tab || pending.origin !== origin ||
        pending.until <= Date.now()) return null;
    if (message.action === "check") return summary(pending);
    if (message.id !== pending.id) return null;
    if (message.action === "undo" && pending.saved) await writeItem(openedId, pending.saved, null);
    else if (message.action === "save" && pending.blob) {
      const item = await decryptEntry(await importKeys(vault.keys), "address-offer:" + pending.id, pending.blob);
      await writeItem(openedId, null, cleanItem("address", item));
    } else if (message.action !== "dismiss") return null;
    await chrome.storage.session.remove(PENDING);
    return { done: true };
  });
}

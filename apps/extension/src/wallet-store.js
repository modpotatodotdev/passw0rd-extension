import { decryptEntry, encryptEntry, generateEntryId, importKeys } from "@passw0rd/crypto";
import { keptVault, keepVault } from "./session.js";
import { cleanItem } from "./wallet-fields.js";

const prefix = v => "passw0rd_wallet." + v.keys.tag + ".";
const aad = id => "wallet:v1:" + id;
export async function active(id) {
  const v = await keptVault();
  if (!v || v.openedId !== id) throw new Error("Unlock this vault again.");
  return v;
}

export async function records(openedId) {
  const v = await active(openedId);
  const keys = await importKeys(v.keys);
  const root = prefix(v);
  const items = [];
  for (const [name, blob] of Object.entries(await chrome.storage.local.get(null))) {
    if (!name.startsWith(root)) continue;
    const id = name.slice(root.length);
    const data = await decryptEntry(keys, aad(id), blob);
    // Listing cards needs only a suffix and the available actions.
    const item = cleanItem(data.kind, data);
    items.push({ id, iv: blob.iv, item: item.kind === "card"
      ? { kind: "card", lastFour: item["cc-number"].slice(-4), hasCode: !!item.securityCode }
      : item });
  }
  await active(openedId);
  return items;
}

export async function readItem(openedId, { id, iv }) {
  const v = await active(openedId);
  const name = prefix(v) + id;
  const blob = (await chrome.storage.local.get(name))[name];
  if (!blob || blob.iv !== iv) throw new Error("This item changed.");
  const data = await decryptEntry(await importKeys(v.keys), aad(id), blob);
  if (!await keepVault(v)) throw new Error("Open the wallet again.");
  return cleanItem(data.kind, data);
}

// All mutations are per item. An Undo must never remove a subsequently edited address.
export async function writeItem(openedId, record, item) {
  const v = await active(openedId);
  const id = record?.id ?? generateEntryId();
  const name = prefix(v) + id;
  const blob = item && await encryptEntry(await importKeys(v.keys), aad(id), cleanItem(item.kind, item));
  return navigator.locks.request("passw0rd-wallet", async () => {
    const old = (await chrome.storage.local.get(name))[name];
    if (old?.iv !== record?.iv) throw new Error("This item changed.");
    await active(openedId);
    if (!blob) return chrome.storage.local.remove(name);
    await chrome.storage.local.set({ [name]: blob });
    return { id, iv: blob.iv };
  });
}

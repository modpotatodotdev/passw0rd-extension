// Settings belong to this installation. Site exceptions are explicit user choices.
export const PREFS = "passw0rd_preferences";
export const defaults = { inline: true, save: true, addresses: false, addressMode: "manual", cards: false, exceptions: [] };

export async function preferences(hostname) {
  const value = (await chrome.storage.local.get(PREFS))[PREFS];
  const settings = { ...defaults, ...value };
  const blocked = settings.exceptions.includes(hostname?.toLowerCase());
  return blocked ? { ...settings, blocked, inline: false, save: false } : settings;
}

// Which site an entry belongs to. Used before a password is put into a page.

/** Parses a stored website. "github.com" means https. Null when it is not a web address. */
export function siteOf(raw) {
  const text = String(raw || "").trim();
  if (!text || /\s/.test(text)) return null;
  try {
    const url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
    return url.protocol === "https:" || url.protocol === "http:" ? url : null;
  } catch {
    return null;
  }
}

const bareHost = (url) => url.hostname.toLowerCase().replace(/^www\./, "");

/**
 * True when `pageUrl` is the site the entry was saved for: the same host ("www." aside).
 * Parent and sibling domains do not count, because on shared hosting they belong to other
 * people. An https entry never matches an http page, which anyone on the network can alter.
 */
export function sameSite(entryUrl, pageUrl) {
  const entry = siteOf(entryUrl);
  const page = siteOf(pageUrl);
  if (!entry || !page) return false;
  if (entry.protocol === "https:" && page.protocol !== "https:") return false;
  return bareHost(entry) === bareHost(page);
}

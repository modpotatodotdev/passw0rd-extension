/// <reference types="chrome" />
import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// The built extension in a real browser, in local mode (no server).

const MASTER = "correct horse battery staple";
const SITE = "https://shop.example";
const LOGIN = `<form onsubmit="event.preventDefault()"><input id="u" type="email"><input id="p" type="password"><button>Log in</button></form>`;

const HEADERS: Record<string, Record<string, string>> = {
  "/strict": { "content-security-policy": "default-src 'none'" },
  "/uploaded": { "content-security-policy": "sandbox allow-scripts allow-forms" },
};

let profile: string;
let context: BrowserContext;
let site: Page;
let popup: Page;

test.setTimeout(60_000); // Argon2id is slow on purpose

test.beforeAll(async () => {
  profile = mkdtempSync(path.join(tmpdir(), "passw0rd-ext-"));
  // Clicking the toolbar button is what lets the popup see the tab's address (activeTab).
  // Playwright cannot click it, so this copy may see every tab's address.
  const copy = path.join(profile, "extension");
  cpSync(path.resolve("apps/extension/dist"), copy, { recursive: true });
  const manifest = JSON.parse(readFileSync(path.join(copy, "manifest.json"), "utf8"));
  manifest.permissions.push("tabs");
  writeFileSync(path.join(copy, "manifest.json"), JSON.stringify(manifest));

  context = await chromium.launchPersistentContext(path.join(profile, "user"), {
    channel: "chromium",
    args: [`--disable-extensions-except=${copy}`, `--load-extension=${copy}`],
  });
  await context.route(/^https?:\/\/(shop\.example|other\.example|usepassw0rd\.com)\//, (r) =>
    r.fulfill({ contentType: "text/html", body: r.request().url().endsWith("/focus") ? `${LOGIN}<script>setTimeout(() => p.focus(), 600)</script>` : LOGIN, headers: HEADERS[new URL(r.request().url()).pathname] ?? {} }),
  );
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  site = await context.newPage();
  await site.goto(SITE);
  popup = await context.newPage();
  await popup.goto(`chrome-extension://${new URL(worker.url()).host}/popup.html`);
});

test.afterAll(async () => {
  await context?.close();
  if (profile) rmSync(profile, { recursive: true, force: true });
});

/** Opens the popup again with `page` as the tab the user is looking at. */
async function openPopupOver(page: Page) {
  await page.bringToFront();
  await popup.reload();
}

/** Our box in the page. The page itself cannot look inside, so neither can this test: it aims. */
const box = (page: Page) => page.locator("[data-passw0rd-ui]");
async function clickBox(page: Page, x: number, y: number) {
  await expect(box(page)).toHaveCount(1);
  await page.waitForTimeout(600); // it ignores clicks in its first moments
  const at = (await box(page).boundingBox())!;
  await page.mouse.click(at.x + at.width * x, at.y + at.height * y);
}
const stored = (key: string) => popup.evaluate(async (k) => (await chrome.storage.session.get(k))[k], key);

test("makes a vault, saves a login from the page in one click, and fills it from the page", async () => {
  await popup.getByRole("button", { name: "Use without an account" }).click();
  await popup.getByPlaceholder("Master password", { exact: true }).fill(MASTER);
  await popup.getByRole("button", { name: "Unlock" }).click();
  await expect(popup.getByText("This creates your vault.")).toBeVisible();
  await popup.getByPlaceholder("Master password again").fill(MASTER);
  await popup.getByRole("button", { name: "Create vault" }).click();
  await expect(popup.getByText("No passwords yet.")).toBeVisible();

  // The password typed on our own site is the master password. It is never offered.
  const ours = await context.newPage();
  await ours.goto("https://usepassw0rd.com/vault");
  await ours.fill("#p", MASTER);
  await ours.getByRole("button", { name: "Log in" }).click();
  await ours.waitForTimeout(500);
  expect(await stored("passw0rd_pending_save")).toBeUndefined();
  await ours.close();

  // Logging in leaves the page. The question comes back on the next one.
  await site.bringToFront();
  await site.fill("#u", "me@shop.example");
  await site.fill("#p", " spaced secret ");
  await site.getByRole("button", { name: "Log in" }).click();
  await expect(box(site)).toHaveCount(1);
  await site.goto(SITE + "/welcome");
  await expect(box(site)).toHaveCount(1);
  expect(await box(site).evaluate((host) => host.shadowRoot), "closed to the page").toBeNull();
  await clickBox(site, 0.25, 0.8);
  await expect(box(site)).toHaveCount(0);
  await openPopupOver(site);
  await expect(popup.locator(".entry-title")).toHaveText("shop.example");
  expect(await stored("passw0rd_pending_save")).toBeUndefined();

  // The same login again is nothing new.
  await site.goto(SITE);
  await site.fill("#u", "me@shop.example");
  await site.fill("#p", " spaced secret ");
  await site.getByRole("button", { name: "Log in" }).click();
  await site.waitForTimeout(500);
  await expect(box(site)).toHaveCount(0);

  // Going to the field shows the login. A click fills it, and nothing before that.
  await site.goto(SITE);
  await site.click("#u");
  await expect(box(site)).toHaveCount(1);
  await expect(site.locator("#p")).toHaveValue("");
  await clickBox(site, 0.5, 0.5);
  await expect(site.locator("#p")).toHaveValue(" spaced secret ");
  await expect(site.locator("#u")).toHaveValue("me@shop.example");

  // A new password for the same login is an update, not a second entry.
  await site.fill("#p", "changed secret");
  await site.getByRole("button", { name: "Log in" }).click();
  await clickBox(site, 0.25, 0.8);
  await expect(box(site)).toHaveCount(0);
  await openPopupOver(site);
  await expect(popup.locator(".entry-title")).toHaveCount(1);
  expect((await stored("passw0rd_vault")).entries[0].password).toBe("changed secret");
});

test("another site gets nothing, a strict one still works, and locking ends it", async () => {
  const other = await context.newPage();
  await other.goto("https://other.example/");
  await other.click("#p");
  await other.waitForTimeout(500);
  await expect(box(other)).toHaveCount(0);

  // From the popup, it takes a second click that names the site.
  const url = popup.url();
  await openPopupOver(other);
  await popup.getByRole("button", { name: "Fill into this page" }).click();
  await expect(popup.getByText("This page is other.example. The entry is for shop.example.")).toBeVisible();
  await expect(other.locator("#p")).toHaveValue("");

  // From the popup on the right site.
  await site.goto(SITE);
  await openPopupOver(site);
  const closed = popup.waitForEvent("close").catch(() => {});
  await popup.getByRole("button", { name: "Fill into this page" }).click();
  await expect(site.locator("#p")).toHaveValue("changed secret");
  await closed;
  popup = await context.newPage();
  await popup.goto(url);
  await site.bringToFront();

  // A page that moves the focus by itself gets nothing. (Asking the page anything counts as a
  // user being there, so wait first.)
  await site.goto(SITE + "/focus");
  await new Promise((done) => setTimeout(done, 1500));
  await expect(box(site)).toHaveCount(0);
  await expect(site.locator("#p")).toBeFocused();

  // A site that forbids all styles: ours still apply.
  await site.goto(SITE + "/strict");
  await site.click("#p");
  await expect(box(site)).toHaveCount(1);
  const cdp = await context.newCDPSession(site);
  await cdp.send("DOM.enable");
  const { nodes } = await cdp.send("DOM.getFlattenedDocument", { depth: -1, pierce: true });
  const ours = nodes.find((n) => n.attributes?.includes("box"))!;
  await cdp.send("CSS.enable");
  const { computedStyle } = await cdp.send("CSS.getComputedStyleForNode", { nodeId: ours.nodeId });
  expect(computedStyle.find((s) => s.name === "background-color")?.value).toBe("rgb(18, 18, 16)");
  await clickBox(site, 0.5, 0.5);
  await expect(site.locator("#p")).toHaveValue("changed secret");

  await openPopupOver(site);
  await popup.getByRole("button", { name: "Lock" }).click();
  expect(await stored("passw0rd_vault"), "no entries and no key left").toBeUndefined();
  await popup.reload();
  await expect(popup.getByPlaceholder("Master password", { exact: true })).toBeVisible();

  // Saving while locked: unlocking the popup finishes it.
  await site.goto(SITE);
  await site.fill("#u", "second@shop.example");
  await site.fill("#p", "another secret");
  await site.getByRole("button", { name: "Log in" }).click();
  await clickBox(site, 0.25, 0.8);
  await expect.poll(async () => (await stored("passw0rd_pending_save"))?.wanted).toBe(true);
  await openPopupOver(site);
  await popup.getByPlaceholder("Master password", { exact: true }).fill(MASTER);
  await popup.getByRole("button", { name: "Unlock" }).click();
  await expect(popup.getByText("Saved the login for shop.example.")).toBeVisible();
  await expect(popup.locator(".entry-title")).toHaveCount(2);

  // The page could not know that this replaces a password, so it is asked again.
  await popup.getByRole("button", { name: "Lock" }).click();
  await site.bringToFront();
  await site.goto(SITE);
  await site.fill("#u", "second@shop.example");
  await site.fill("#p", "a third one");
  await site.getByRole("button", { name: "Log in" }).click();
  await clickBox(site, 0.25, 0.8);
  await expect.poll(async () => (await stored("passw0rd_pending_save"))?.wanted).toBe(true);
  await openPopupOver(site);
  await popup.getByPlaceholder("Master password", { exact: true }).fill(MASTER);
  await popup.getByRole("button", { name: "Unlock" }).click();
  await expect(popup.getByText("Update the password for shop.example as second@shop.example?")).toBeVisible();
  const passwords = async () => (await stored("passw0rd_vault")).entries.map((e: { password: string }) => e.password);
  expect(await passwords()).not.toContain("a third one");
  await popup.getByRole("button", { name: "Update", exact: true }).click();
  await expect(popup.getByText("Updated the password for shop.example.")).toBeVisible();
  expect(await passwords()).toContain("a third one");
  await expect(popup.locator(".entry-title")).toHaveCount(2);
});

test("a page that only looks like the site, a lock halfway, and a new account", async () => {
  // Uploaded files that a site shows in a sandbox have its address, but are not the site.
  await site.bringToFront();
  await site.goto(SITE + "/uploaded");
  await site.click("#p");
  await site.waitForTimeout(500);
  await expect(box(site)).toHaveCount(0);

  // The question follows a login around its own site, not to someone else's.
  await site.goto(SITE);
  await site.fill("#u", "third@shop.example");
  await site.fill("#p", "third secret");
  await site.getByRole("button", { name: "Log in" }).click();
  await expect(box(site)).toHaveCount(1);
  await site.goto("https://other.example/");
  await site.waitForTimeout(500);
  await expect(box(site)).toHaveCount(0);
  await site.goto(SITE + "/account");
  await expect(box(site)).toHaveCount(1);

  // Locked while the save is on its way: it is saved, and the vault stays locked.
  const [worker] = context.serviceWorkers();
  await worker!.evaluate(() => {
    const get = chrome.storage.local.get.bind(chrome.storage.local) as any;
    (chrome.storage.local as any).get = async (key: string) => {
      if (key === "passw0rd_local_v2") await new Promise((done) => setTimeout(done, 500));
      return get(key);
    };
  });
  await clickBox(site, 0.25, 0.8);
  await site.waitForTimeout(200);
  await popup.evaluate(() => chrome.storage.session.remove("passw0rd_vault"));
  await expect.poll(() => stored("passw0rd_pending_save"), { timeout: 8000 }).toBeUndefined();
  expect(await stored("passw0rd_vault")).toBeUndefined();

  // Someone else signs in: a login waiting for an unlock has to be asked about again.
  await popup.evaluate(async () => {
    await chrome.storage.local.set({ passw0rd_local_mode: "false" });
    await chrome.storage.session.set({ passw0rd_pending_save: { id: "x", at: Date.now(), wanted: true, url: "https://shop.example", hostname: "shop.example", username: "a", password: "b" } });
    await chrome.cookies.set({ url: "https://api.usepassw0rd.com/", name: "__Host-passw0rd_session", value: "someone-else", path: "/", secure: true });
  });
  await expect.poll(async () => (await stored("passw0rd_pending_save")).wanted).toBe(false);
});

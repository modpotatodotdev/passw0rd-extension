/// <reference types="chrome" />
import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const CARD = '<form method="post" onsubmit="event.preventDefault()"><input autocomplete="cc-number" id="number"><input autocomplete="cc-exp-month" id="month"><input autocomplete="cc-exp-year" id="year"><input type="password" autocomplete="cc-csc" id="code"><button>Pay</button></form>';
const ADDRESS = '<form onsubmit="event.preventDefault()"><input autocomplete="shipping address-line1" id="street"><input autocomplete="shipping address-level2" id="city"><button>Ship</button></form>';
const PAN = "4111111111111111"; // Synthetic test number
const CODE = "0482"; // Keep the leading zero through storage, copy and fill.
let profile: string;
let context: BrowserContext;
let page: Page, popup: Page;
const button = (name: string) => popup.getByRole("button", { name, exact: true });
const saveCode = () => popup.getByLabel("Save security code on this device");
const codeInput = () => popup.getByLabel("Security code", { exact: true });
const storage = () => popup.evaluate(async () => JSON.stringify(await chrome.storage.local.get(null)));
const count = () => popup.evaluate(async () => Object.keys(await chrome.storage.local.get(null)).filter(k => k.startsWith("passw0rd_wallet.")).length);
const openOn = async (route: string) => {
  await page.bringToFront();
  await page.goto("https://shop.example/" + route);
  await popup.reload();
  await button("Wallet").click();
  await expect(popup.getByText("Fill on https://shop.example")).toBeVisible();
};

// The unsafe-target tests visit fifteen pages each. That takes about 50 s on a fast PC.
test.describe.configure({ mode: "serial", timeout: 180_000 });
test.beforeAll(async () => {
  profile = mkdtempSync(path.join(tmpdir(), "passw0rd-wallet-"));
  const copy = path.join(profile, "extension");
  cpSync(path.resolve("apps/extension/dist"), copy, { recursive: true });
  const manifest = JSON.parse(readFileSync(path.join(copy, "manifest.json"), "utf8"));
  manifest.permissions.push("tabs"); // Simulate activeTab from a toolbar click, only in this test copy.
  writeFileSync(path.join(copy, "manifest.json"), JSON.stringify(manifest));
  context = await chromium.launchPersistentContext(path.join(profile, "user"), {
    channel: "chromium", args: [`--disable-extensions-except=${copy}`, `--load-extension=${copy}`],
  });
  await context.route("https://shop.example/**", r => {
    const name = new URL(r.request().url()).pathname;
    const forms: Record<string, string> = {
      "/cross": CARD.replace("<form ", '<form action="https://other.example/" '),
      "/hidden": CARD.replace('id="number"', 'id="number" style="display:none"'),
      "/get": CARD.replace('method="post"', 'method="get"'),
      "/override": CARD.replace("<button>", '<button formmethod="get">'),
      "/duplicate": CARD + CARD, "/frame": '<iframe src="/card"></iframe>',
      "/mislabeled": CARD.replace('id="number"', 'id="number" aria-label="CVV"'),
      "/no-code": CARD.replace('<input type="password" autocomplete="cc-csc" id="code">', ""),
      "/otp": CARD.replace('autocomplete="cc-csc"', 'autocomplete="one-time-code"'),
      "/hidden-code": CARD.replace('id="code"', 'id="code" hidden'),
      "/duplicate-code": CARD.replace("<button>", '<input autocomplete="cc-csc"><button>'),
      "/password-code": CARD.replace('id="code"', 'id="code" aria-label="Password"'),
      "/occupied-code": CARD.replace('id="code"', 'id="code" value="987"'),
      "/short-code": CARD.replace('id="code"', 'id="code" maxlength="3"'),
      "/zero-code": CARD.replace('id="code"', 'id="code" maxlength="0"'),
      "/long-code": CARD.replace('id="code"', 'id="code" minlength="5"'),
      "/other-card": CARD.replace('autocomplete="cc-csc"', 'autocomplete="section-second cc-csc"'),
      "/covered-code": CARD.replace('id="code"', 'id="code" style="pointer-events:none"'),
      "/address": ADDRESS, "/combined": ADDRESS.replace("</form>", '<input autocomplete="cc-csc"></form>'),
    };
    return r.fulfill({ contentType: "text/html", body: forms[name] || CARD });
  });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  page = await context.newPage();
  await page.goto("https://shop.example/card");
  popup = await context.newPage();
  await popup.goto(`chrome-extension://${new URL(worker.url()).host}/popup.html`);
  await button("Use without an account").click();
  await popup.getByPlaceholder("Master password", { exact: true }).fill("offline synthetic wallet");
  await button("Unlock").click();
  await popup.getByPlaceholder("Master password again").fill("offline synthetic wallet");
  await button("Create vault").click();
  await expect(button("Wallet")).toBeVisible();
});
test.afterAll(async () => {
  await context?.close();
  if (profile) rmSync(profile, { recursive: true, force: true });
});

test("cards are opt-in and saving a card leaves security codes off by default", async () => {
  await page.bringToFront();
  await button("Settings").click();
  const cards = popup.getByLabel("Payment card filling");
  await expect(cards).not.toBeChecked();
  await cards.check();
  await popup.getByLabel("Address filling").check();
  await button("Back").click();
  await button("Wallet").click();
  await button("Add card").click();
  await expect(saveCode()).not.toBeChecked();
  await expect(codeInput()).toBeHidden();
  await popup.getByLabel("Name on card").fill("Synthetic Holder");
  await popup.getByLabel("Card number").fill(PAN);
  await popup.getByLabel("Expires").fill("09/30");
  await button("Save card").click();
  await expect(popup.getByText("•••• 1111")).toBeVisible();
  await expect(button("Copy security code")).toHaveCount(0);
  await expect(button("Fill with code")).toHaveCount(0);
  const data = await storage();
  expect(data).not.toContain(PAN);
  expect(data).not.toContain("Synthetic Holder");
  expect(await count()).toBe(1);
  await expect(page.locator("#number")).toHaveValue("");
  await button("Fill").click();
  await expect(popup.locator(".wallet-status")).toContainText("Filled");
  await expect(page.locator("#number")).toHaveValue(PAN);
  await expect(page.locator("#month")).toHaveValue("09");
  await expect(page.locator("#year")).toHaveValue("2030");
  await expect(page.locator("#code")).toHaveValue("");
  await page.locator("#code").fill("123");
  await page.getByRole("button").click();
  await page.waitForTimeout(400);
  await expect(page.locator("[data-passw0rd-ui]")).toHaveCount(0);
  expect(await popup.evaluate(async () => (await chrome.storage.session.get("passw0rd_pending_save")).passw0rd_pending_save)).toBeUndefined();
});

test("refuses ambiguous, invisible, cross-site, framed or changed targets", async () => {
  for (const route of ["hidden", "cross", "duplicate", "frame", "mislabeled", "get", "override"]) {
    await openOn(route);
    await button("Fill").click();
    await expect(popup.locator(".wallet-status")).toContainText("No compatible form");
    if (route !== "frame") await expect(page.locator("#number").first()).toHaveValue("");
    else await expect(page.frameLocator("iframe").locator("#number")).toHaveValue("");
  }
  await openOn("card");
  await page.goto("https://shop.example/different");
  await button("Fill").click();
  await expect(popup.locator(".wallet-status")).toContainText("Unable");
  await expect(page.locator("#number")).toHaveValue("");
});

test("a saved security code is masked, encrypted locally and only copied or filled on request", async () => {
  await openOn("card");
  await button("Edit").click();
  await saveCode().check();
  await expect(codeInput()).toHaveAttribute("type", "password");
  await codeInput().fill(CODE);
  await button("Save card").click();
  await expect(button("Fill with code")).toBeVisible();
  await expect(popup.locator(".wallet")).not.toContainText(CODE);
  await button("Edit").click();
  await expect(saveCode()).toBeChecked();
  await expect(codeInput()).toHaveValue("");
  await popup.getByLabel("Name on card").fill("Updated Holder");
  await button("Save card").click();
  await expect(button("Fill with code")).toBeVisible();

  // Test both copy actions without ever touching the computer's clipboard.
  await popup.evaluate(() => {
    const writes: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      value: { writes, writeText: async (value: string) => { writes.push(value); } },
    });
  });
  const copied = () => popup.evaluate(() => (navigator.clipboard as Clipboard & { writes: string[] }).writes);
  await button("Copy number").click();
  await expect.poll(copied).toEqual([PAN]);
  await button("Copy security code").click();
  await expect.poll(copied).toEqual([PAN, CODE]);
  await expect(page.locator("#number")).toHaveValue("");
  await expect(page.locator("#code")).toHaveValue("");
  await button("Fill").click();
  await expect(page.locator("#number")).toHaveValue(PAN);
  await expect(page.locator("#code")).toHaveValue("");
  await expect.poll(copied).toEqual([PAN, CODE]);

  for (const route of ["card", "repeat"]) {
    await openOn(route);
    await expect(page.locator("#code")).toHaveValue("");
    await button("Fill with code").click();
    await expect(popup.locator(".wallet-status")).toContainText("Filled");
    await expect(page.locator("#number")).toHaveValue(PAN);
    await expect(page.locator("#code")).toHaveValue(CODE);
  }
  await page.getByRole("button", { name: "Pay" }).click();
  await page.waitForTimeout(400);
  await expect(page.locator("[data-passw0rd-ui]")).toHaveCount(0);
  const state = await popup.evaluate(async () => ({
    local: await chrome.storage.local.get(null),
    session: await chrome.storage.session.get(null),
    sync: await chrome.storage.sync.get(null),
  }));
  expect(state.session.passw0rd_pending_save).toBeUndefined();
  expect(state.sync).toEqual({});
  expect(JSON.stringify(state)).not.toContain(PAN);
  expect(JSON.stringify(state)).not.toContain(JSON.stringify(CODE));
  expect(JSON.stringify(state)).not.toContain("Updated Holder");
  expect(await count()).toBe(1);
});

test("fill with code rejects unsafe targets without partially filling a card", async () => {
  for (const route of [
    "no-code", "otp", "hidden-code", "duplicate-code", "password-code", "occupied-code", "short-code",
    "zero-code", "long-code", "other-card", "covered-code", "cross", "get", "override", "frame",
  ]) {
    await openOn(route);
    await button("Fill with code").click();
    await expect(popup.locator(".wallet-status"), route).toContainText("No compatible form");
    const doc = route === "frame" ? page.frameLocator("iframe") : page;
    await expect(doc.locator("#number"), route).toHaveValue("");
    if (route !== "no-code") await expect(doc.locator("#code"), route).toHaveValue(route === "occupied-code" ? "987" : "");
    if (route === "duplicate-code") await expect(page.locator('[autocomplete="cc-csc"]').last()).toHaveValue("");
  }
});

test("a code can be replaced and removed independently of the card", async () => {
  await openOn("card");
  await button("Edit").click();
  await popup.getByLabel("Card number").fill("5555555555554444");
  await button("Save card").click();
  await expect(popup.locator(".wallet-status")).toContainText("Enter a 3 or 4 digit security code.");
  await popup.getByLabel("Card number").fill(PAN);
  await codeInput().fill("071");
  await button("Save card").click();
  await button("Fill with code").click();
  await expect(page.locator("#code")).toHaveValue("071");
  await button("Edit").click();
  await saveCode().uncheck();
  await expect(codeInput()).toBeHidden();
  await button("Save card").click();
  await expect(button("Copy number")).toBeVisible();
  await openOn("card");
  await expect(button("Copy security code")).toHaveCount(0);
  await expect(button("Fill with code")).toHaveCount(0);
  await button("Fill").click();
  await expect(page.locator("#number")).toHaveValue(PAN);
  await expect(page.locator("#code")).toHaveValue("");
});

test("manual address filling, automatic save with Undo, and exclusions", async () => {
  await openOn("address");
  await button("Add address").click();
  await popup.getByLabel("Street address").fill("8 West Street");
  await popup.getByLabel("City").fill("Boston");
  await button("Save address").click();
  await popup.locator(".wallet-row").filter({ hasText: "8 West Street" }).getByRole("button", { name: "Fill" }).click();
  await expect(page.locator("#street")).toHaveValue("8 West Street");
  await expect(page.locator("#city")).toHaveValue("Boston");
  expect(await storage()).not.toContain("8 West Street");
  await popup.locator(".wallet").getByRole("button", { name: "Settings" }).click();
  const mode = popup.getByLabel("Save addresses");
  const setMode = async (value: string) => {
    await mode.selectOption(value);
    await expect.poll(() => popup.evaluate(async () =>
      (await chrome.storage.local.get("passw0rd_preferences")).passw0rd_preferences.addressMode)).toBe(value);
    await page.bringToFront();
  };
  await expect(mode).toHaveValue("manual");
  await setMode("auto");
  await page.reload();
  const ship = async () => {
    await page.locator("#street").pressSequentially("9 East Avenue");
    await page.locator("#city").pressSequentially("Cambridge");
    await page.getByRole("button", { name: "Ship" }).click();
  };
  await ship();
  const box = page.locator("[data-passw0rd-ui]");
  await expect(box).toHaveCount(1);
  await expect.poll(count).toBe(3);
  await page.waitForTimeout(600);
  const at = (await box.boundingBox())!;
  await page.mouse.click(at.x + at.width * .25, at.y + at.height - 28);
  await expect.poll(count).toBe(2);
  await page.goto("https://shop.example/combined");
  await ship();
  await page.waitForTimeout(300);
  expect(await count()).toBe(2);
  await setMode("ask");
  await page.goto("https://shop.example/address");
  await ship();
  await expect(box).toHaveCount(1);
  expect(await count()).toBe(2);
  await page.goto("https://shop.example/receipt");
  await expect(box).toHaveCount(1);
  await page.waitForTimeout(600);
  const prompt = (await box.boundingBox())!;
  await page.mouse.click(prompt.x + prompt.width * .25, prompt.y + prompt.height - 28);
  await expect.poll(count).toBe(3);
  await setMode("auto");
  await popup.getByLabel("Turn off on shop.example").check();
  await page.goto("https://shop.example/address");
  await ship();
  await page.waitForTimeout(300);
  await expect(box).toHaveCount(0);
  expect(await count()).toBe(3);
  await button("Back").click();
  await button("Wallet").click();
  await expect(button("Fill")).toHaveCount(0);
  await popup.locator(".wallet-row").filter({ hasText: "1111" }).getByText("Edit").click();
  await expect(popup.getByLabel("Card number")).toHaveValue(PAN);
  await popup.evaluate(async () => chrome.storage.session.remove("passw0rd_vault"));
  await expect(popup.locator(".wallet input")).toHaveCount(0);
});

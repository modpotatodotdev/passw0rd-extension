import { expect, test, type Page } from "@playwright/test";
import path from "node:path";

// The content script in an ordinary page, with stand-ins for the extension around it. Here its
// shadow root is open so that the test can look inside. extension.spec.ts has the real thing.

const EXTENSION = path.resolve("apps/extension");

interface Vault {
  state: "open" | "locked" | "none";
  logins?: { id: string; username: string; title: string }[];
}
const SAM: Vault = { state: "open", logins: [{ id: "1", username: "sam@mail.example", title: "Shop" }, { id: "2", username: "work@mail.example", title: "Shop" }] };

/** `blind` is Firefox, where the browser cannot say whether something is covered. */
async function load(page: Page, html: string, vault: Vault = { state: "none" }, blind = false) {
  await page.goto("about:blank"); // or the script of the page before would still be there
  await page.setContent(html);
  if (blind) await page.evaluate(() => delete (IntersectionObserverEntry.prototype as any).isVisible);
  await page.evaluate((v) => {
    const w = window as any;
    w.sent = [];
    const attach = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function (init) {
      return attach.call(this, { ...init, mode: "open" });
    };
    const stored: Record<string, unknown> = {};
    w.chrome = {
      runtime: {
        onMessage: { addListener: () => {} },
        sendMessage: async (m: any) => {
          w.sent.push(m);
          if (m.type === "LOGINS_FOR_PAGE") return v;
          if (m.type === "LOGIN_TO_FILL") return { username: v.logins?.find((l) => l.id === m.id)?.username, password: m.usernameOnly ? "" : `secret-${m.id}` };
          if (m.type === "SAVE_CREDENTIAL_OFFER") return m.quiet ? null : { hostname: "shop.example", username: m.username, update: false };
          if (m.type === "SAVE_PENDING") return { saved: true };
          if (m.type === "OPEN_POPUP") return true;
          return null;
        },
      },
      storage: { local: { get: async (k: string) => ({ [k]: stored[k] }), set: async (o: object) => void Object.assign(stored, o) } },
    };
  }, vault);
  await page.addScriptTag({ path: path.join(EXTENSION, "dist/src/content.js") });
}
const sent = (page: Page) => page.evaluate(() => (window as any).sent.map((m: any) => m.type) as string[]);
/** The box ignores clicks in its first moments. */
const settle = (page: Page) => page.waitForTimeout(450);

const SIGN_UP = `<form action="/register" onsubmit="event.preventDefault()">
  <input id="email" type="email"><input id="p1" type="password" autocomplete="new-password"><input id="p2" type="password" autocomplete="new-password">
  <button>Create account</button></form>`;
const LOG_IN = `<form onsubmit="event.preventDefault()"><input id="u" type="email"><input id="p" type="password"><button>Log in</button></form>`;

test("signing up: shows a new password, fills it, and offers to save it", async ({ page }) => {
  await load(page, SIGN_UP);
  await page.fill("#email", "new@mail.example");
  await page.click("#p1");
  const use = page.getByRole("button", { name: "Use this new password" });
  await expect(use).toContainText("Use this new password");
  const first = await use.locator(".secret").innerText();
  expect(first).toMatch(/^\S{20}$/);

  // The options change it and are remembered.
  await page.getByRole("button", { name: "More options" }).click();
  await page.getByLabel("Length").fill("32");
  await page.getByLabel("Symbols").uncheck();
  await page.getByLabel("Avoid look-alikes").check();
  await expect(use.locator(".secret")).toHaveText(/^[A-HJ-NP-Za-kmnp-z2-9]{32}$/);
  await page.keyboard.press("Escape");
  await expect(use).toHaveCount(0);
  await page.click("#p1");
  await expect(use.locator(".secret")).toHaveText(/^[A-HJ-NP-Za-kmnp-z2-9]{32}$/);
  const password = await use.locator(".secret").innerText();

  await settle(page);
  await use.click();
  await expect(page.locator("#p1")).toHaveValue(password);
  await expect(page.locator("#p2")).toHaveValue(password);
  // Kept at once, in case the site never sends a form.
  expect(await page.evaluate(() => (window as any).sent.at(-1))).toEqual({ type: "SAVE_CREDENTIAL_OFFER", quiet: true, username: "new@mail.example", password });

  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByText("Save in passw0rd?")).toBeVisible();
  await settle(page);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await expect(page.locator("[data-passw0rd-ui]")).toHaveCount(0);
});

test("logging in: shows the saved usernames, and one click fills the form", async ({ page }) => {
  await load(page, LOG_IN, SAM);
  await page.click("#u");
  await expect(page.getByRole("button", { name: "work@mail.example" })).toBeVisible();
  await settle(page);
  await page.getByRole("button", { name: "sam@mail.example" }).click();
  await expect(page.locator("#u")).toHaveValue("sam@mail.example");
  await expect(page.locator("#p")).toHaveValue("secret-1");
  await expect(page.locator("[data-passw0rd-ui]")).toHaveCount(0);

  // By keyboard, from the password field.
  await page.fill("#p", "");
  await page.click("#p");
  await expect(page.getByRole("button", { name: "work@mail.example" })).toBeVisible();
  await settle(page);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(page.locator("#p")).toHaveValue("secret-2");
});

test("another manager's login and generated password stay untouched", async ({ page }) => {
  for (const [username, password] of [["other@mail.example", ""], ["", "other secret"]]) {
    await load(page, LOG_IN, SAM);
    await page.fill("#u", username);
    await page.fill("#p", password);
    await page.click("#p");
    await settle(page);
    await page.getByRole("button", { name: "sam@mail.example" }).click();
    await expect(page.getByText("Clear the existing login before filling another.")).toBeVisible();
    await expect(page.locator("#u")).toHaveValue(username);
    await expect(page.locator("#p")).toHaveValue(password);
  }
  await load(page, SIGN_UP);
  await page.fill("#p2", "already generated");
  await page.click("#p1");
  await settle(page);
  await page.getByRole("button", { name: "Use this new password" }).click();
  await expect(page.getByText("Clear the new password fields first")).toBeVisible();
  await expect(page.locator("#p1")).toHaveValue("");
  await expect(page.locator("#p2")).toHaveValue("already generated");
  expect(await sent(page)).not.toContain("SAVE_CREDENTIAL_OFFER");
});

test("works out what a field is for", async ({ page }) => {
  // A log-in page that says "new-password" to stop autofill.
  await load(page, LOG_IN.replace('type="password"', 'type="password" autocomplete="new-password"'), SAM);
  await page.click("#p");
  await expect(page.getByRole("button", { name: "sam@mail.example" })).toBeVisible();

  // The first of two steps gets the username and nothing else.
  await load(page, `<form><input id="u" autocomplete="username"></form><form><input id="news" type="email"></form>`, SAM);
  await page.click("#u");
  await settle(page);
  await page.getByRole("button", { name: "sam@mail.example" }).click();
  await expect(page.locator("#u")).toHaveValue("sam@mail.example");
  expect(await page.evaluate(() => (window as any).sent.find((m: any) => m.type === "LOGIN_TO_FILL").usernameOnly)).toBe(true);
  await page.click("#news");
  await page.waitForTimeout(200);
  await expect(page.locator("[data-passw0rd-ui]")).toHaveCount(0);

  // Changing a password: the current one is filled, the new ones are made.
  await load(page, `<form><input id="old" type="password" autocomplete="current-password"><input id="n1" type="password" autocomplete="new-password"><input id="n2" type="password" autocomplete="new-password"></form>`, SAM);
  await page.click("#n1");
  await settle(page);
  await page.getByRole("button", { name: "Use this new password" }).click();
  await expect(page.locator("#old")).toHaveValue("");
  await page.click("#old");
  await settle(page);
  await page.getByRole("button", { name: "sam@mail.example" }).click();
  await expect(page.locator("#old")).toHaveValue("secret-1");
  await expect(page.locator("#n1")).not.toHaveValue("secret-1");

  // Locked: one row that leads to the popup.
  await load(page, LOG_IN, { state: "locked" });
  await page.click("#p");
  await settle(page);
  await page.getByRole("button", { name: "Unlock passw0rd" }).click();
  expect(await sent(page)).toContain("OPEN_POPUP");
});

test("a page cannot press the box or trick someone into pressing it", async ({ page }) => {
  const tricks: Record<string, () => void> = {
    "a see-through box, and an event that has us move it": () => {
      (document.querySelector("[data-passw0rd-ui]") as HTMLElement).style.setProperty("opacity", "0.01", "important");
      window.dispatchEvent(new Event("scroll"));
    },
    "a box taken out of the top layer and covered": () => {
      (document.querySelector("[data-passw0rd-ui]") as HTMLElement).hidePopover();
      const cover = document.createElement("div");
      cover.style.cssText = "position:fixed;inset:0;z-index:2147483647;background:white;pointer-events:none";
      document.body.append(cover);
    },
    "something drawn over it from a shadow root": () => {
      const hidden = document.createElement("div");
      const cover = document.createElement("div");
      cover.popover = "manual";
      cover.style.cssText = "inset:0;width:100vw;height:100vh;background:white;pointer-events:none";
      hidden.attachShadow({ mode: "open" }).append(cover);
      document.body.append(hidden);
      cover.showPopover();
    },
    "a box shrunk by the page": () => (document.querySelector("[data-passw0rd-ui]") as HTMLElement).style.setProperty("scale", "0.9", "important"),
    "a box put somewhere else": () => document.querySelector("form")!.append(document.querySelector("[data-passw0rd-ui]")!),
    "a click made by script": () => (document.querySelector("[data-passw0rd-ui]")!.shadowRoot!.querySelector(".row") as HTMLElement).click(),
    "a see-through box": () => (document.querySelector("[data-passw0rd-ui]") as HTMLElement).style.setProperty("opacity", "0.01", "important"),
    "something drawn over it": () => {
      const cover = document.createElement("div");
      cover.popover = "manual";
      cover.style.cssText = "inset:0;width:100vw;height:100vh;background:white;pointer-events:none";
      cover.textContent = "Click here to win";
      document.body.append(cover);
      cover.showPopover();
    },
  };
  for (const [name, trick] of Object.entries(tricks).flatMap((t) => [t, [`${t[0]} (blind)`, t[1]] as const])) {
    // See SECURITY.md for the visibility limit in browsers without trackVisibility.
    if (name === "something drawn over it from a shadow root (blind)") continue;
    await load(page, LOG_IN, SAM, name.endsWith("(blind)"));
    await page.click("#p");
    const row = page.getByRole("button", { name: "sam@mail.example" });
    await expect(row).toBeVisible();
    await settle(page);
    const at = (await row.boundingBox())!;
    await page.evaluate(trick);
    await page.waitForTimeout(200);
    if (!name.startsWith("a click made by script")) await page.mouse.click(at.x + 20, at.y + 10);
    await page.waitForTimeout(200);
    expect(await sent(page), name).not.toContain("LOGIN_TO_FILL");
    await expect(page.locator("#p"), name).toHaveValue("");
  }

  // A click that was already on its way when the box appeared.
  await load(page, LOG_IN, SAM);
  await page.click("#p");
  await page.getByRole("button", { name: "sam@mail.example" }).click({ timeout: 250, force: true }).catch(() => {});
  expect(await sent(page)).not.toContain("LOGIN_TO_FILL");
});

test("a site's own styles do not reach the box, and a modal dialog does not block it", async ({ page }) => {
  await load(
    page,
    `<style>button { width: 100%; margin-top: 22px; padding: 13px; text-transform: uppercase } input { width: 100%; padding: 12px } span, div { letter-spacing: 4px; line-height: 3 }</style>
     <dialog>${SIGN_UP}</dialog>`,
  );
  await page.evaluate(() => document.querySelector("dialog")!.showModal());
  await page.click("#p1");
  const use = page.getByRole("button", { name: "Use this new password" });
  const box = (await page.locator("[data-passw0rd-ui]").boundingBox())!;
  const row = (await use.boundingBox())!;
  expect(row.width).toBeGreaterThan(box.width / 2);
  expect(row.height).toBeLessThan(70);
  for (const name of ["Copy", "More options"]) {
    const tool = (await page.getByRole("button", { name }).boundingBox())!;
    expect(tool.x + tool.width, name).toBeLessThanOrEqual(box.x + box.width);
  }
  await expect(use).toHaveCSS("text-transform", "none");
  await settle(page);
  await use.click();
  await expect(page.locator("#p2")).toHaveValue(/^\S{20}$/);
});

test("the save question cannot be pressed by the page either", async ({ page }) => {
  for (const trick of ["see-through", "see-through and scrolled", "moved", "too soon"]) {
    await load(page, LOG_IN, undefined, true);
    await page.fill("#u", "me@mail.example");
    await page.fill("#p", "typed");
    await page.click("button");
    const save = page.getByRole("button", { name: "Save", exact: true });
    await expect(save).toBeVisible();
    if (trick !== "too soon") await settle(page);
    const at = (await save.boundingBox())!;
    await page.evaluate((how) => {
      const host = document.querySelector("[data-passw0rd-ui]") as HTMLElement;
      if (how.startsWith("see-through")) host.style.setProperty("opacity", "0.01", "important");
      if (how.endsWith("scrolled")) window.dispatchEvent(new Event("scroll"));
      if (how === "moved") host.style.setProperty("top", "18px", "important");
      if (how === "too soon") (host.shadowRoot!.querySelector(".yes") as HTMLElement).click();
    }, trick);
    await page.mouse.click(at.x + 10, at.y + 10);
    await page.waitForTimeout(150);
    expect(await sent(page), trick).not.toContain("SAVE_PENDING");
  }
  // Nor can it make up a login nobody typed, from a script.
  await load(page, LOG_IN);
  await page.waitForTimeout(100);
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { value: true });
    (document.querySelector("#p") as HTMLInputElement).value = "planted";
    document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true }));
  });
  expect(await sent(page)).not.toContain("SAVE_CREDENTIAL_OFFER");
});

test("log-in pages that are not a plain form", async ({ page }) => {
  // No form at all: the login went through when the password field is gone.
  await load(page, `<div id="app"><input id="u" type="email"><input id="p" type="password"><button id="eye" type="button">Show</button><button id="go">Log in</button></div>
    <script>eye.onclick = () => (p.type = "text"); go.onclick = () => setTimeout(() => (app.textContent = "Welcome"), 300)</script>`);
  await page.fill("#u", "me@mail.example");
  await page.fill("#p", "typed");
  await page.click("#eye");
  await page.waitForTimeout(400);
  await expect(page.getByText("Save in passw0rd?")).toHaveCount(0);
  await page.click("#go");
  await expect(page.getByText("Save in passw0rd?")).toBeVisible();
  expect(await page.evaluate(() => (window as any).sent.find((m: any) => m.type === "SAVE_CREDENTIAL_OFFER"))).toMatchObject({ username: "me@mail.example", password: "typed" });

  // The email first, without saying so in the markup, then the password.
  await load(page, `<form id="login-form" onsubmit="event.preventDefault()"><input id="u" type="email"><button>Next</button></form>`, SAM);
  await page.click("#u");
  await settle(page);
  await page.getByRole("button", { name: "sam@mail.example" }).click();
  await expect(page.locator("#u")).toHaveValue("sam@mail.example");
  await page.click("button");
  expect(await page.evaluate(() => (window as any).sent.at(-1))).toEqual({ type: "FIRST_STEP", username: "sam@mail.example" });

  // A one-time code is not a password, and fields can belong to a form they are not inside.
  await load(page, `<form id="f" onsubmit="event.preventDefault()"><input id="code" type="password" autocomplete="one-time-code"><input id="p" type="password"></form><input id="u" type="email" form="f">`, SAM);
  await page.click("#code");
  await page.waitForTimeout(250);
  await expect(page.locator("[data-passw0rd-ui]")).toHaveCount(0);
  await page.click("#p");
  await settle(page);
  await page.getByRole("button", { name: "sam@mail.example" }).click();
  await expect(page.locator("#u")).toHaveValue("sam@mail.example");
  await expect(page.locator("#code")).toHaveValue("");

  // Changing a password with two bare fields leaves the current one alone.
  await load(page, `<form onsubmit="event.preventDefault()"><input id="old" type="password" name="current_pw"><input id="n" type="password" name="pw"></form>`);
  await page.fill("#old", "before");
  await page.click("#n");
  await settle(page);
  await page.getByRole("button", { name: "Use this new password" }).click();
  await expect(page.locator("#old")).toHaveValue("before");
  await expect(page.locator("#n")).toHaveValue(/^\S{20}$/);

  // The last kind of character cannot be switched off, also after opening the box again.
  await page.click("#n");
  await page.getByRole("button", { name: "More options" }).click();
  for (const name of ["A to Z", "a to z", "Symbols"]) await page.getByLabel(name, { exact: true }).uncheck();
  await page.keyboard.press("Escape");
  await page.click("#n");
  await page.getByRole("button", { name: "More options" }).click();
  await expect(page.getByLabel("0 to 9")).toBeDisabled();
});

test("only a login that went through is offered, and only once", async ({ page }) => {
  const offers = async () => (await sent(page)).filter((type) => type === "SAVE_CREDENTIAL_OFFER").length;
  const app = (button: string, then: string) => `<div id="app"><input id="u" type="email" value="me@mail.example"><input id="p" type="password"><button id="b">${button}</button></div><script>b.onclick = () => { ${then} }</script>`;

  // Thinking about it, then "wrong password".
  await load(page, app("Log in", "p.disabled = true; setTimeout(() => (p.disabled = false), 400)"));
  await page.fill("#p", "wrong");
  await page.click("#b");
  await page.waitForTimeout(900);
  expect(await offers(), "a failed login").toBe(0);

  await load(page, app("Cancel", "app.remove()"));
  await page.fill("#p", "half a passw");
  await page.click("#b");
  await page.waitForTimeout(600);
  expect(await offers(), "giving up").toBe(0);

  // Turned down, and then the form goes away.
  await load(page, `<form id="f" onsubmit="event.preventDefault()"><input id="u" type="email"><input id="p" type="password"><button>Log in</button></form>`);
  await page.fill("#p", "typed");
  await page.click("button");
  await expect(page.getByText("Save in passw0rd?")).toBeVisible();
  await settle(page);
  await page.getByRole("button", { name: "Don't save" }).click();
  await page.evaluate(() => document.querySelector("#f")!.remove());
  await page.waitForTimeout(600);
  expect(await offers(), "turned down").toBe(1);
  expect(await sent(page)).toContain("CLEAR_PENDING_SAVE");
});

test("ordinary pages with labels, dialogs and popovers", async ({ page }) => {
  // Only the label says which one is the current password.
  await load(page, `<form onsubmit="event.preventDefault()"><label for="a">Current password</label><input id="a" type="password"><label for="b">New password</label><input id="b" type="password"></form>`);
  await page.fill("#a", "before");
  await page.click("#b");
  await settle(page);
  await page.getByRole("button", { name: "Use this new password" }).click();
  await expect(page.locator("#a")).toHaveValue("before");
  await expect(page.locator("#b")).toHaveValue(/^\S{20}$/);

  // A login made of web components in a modal dialog, with a cookie notice in the corner.
  await load(page, `<div id="cookies" popover="manual" style="inset:auto auto 0 0">Cookies!</div><dialog><x-login></x-login></dialog>`, SAM);
  await page.evaluate(() => {
    const root = document.querySelector("x-login")!.attachShadow({ mode: "open" });
    root.innerHTML = '<input id="u" type="email"><input id="p" type="password"><button>Log in</button>';
    document.querySelector("dialog")!.showModal();
    document.querySelector<HTMLElement>("#cookies")!.showPopover();
  });
  await page.click("#p");
  await settle(page);
  await page.getByRole("button", { name: "sam@mail.example" }).click();
  await expect(page.locator("#p")).toHaveValue("secret-1");
  await expect(page.locator("#u")).toHaveValue("sam@mail.example");

  // The question while a dialog is open.
  await load(page, `<dialog>${LOG_IN}</dialog>`);
  await page.evaluate(() => document.querySelector("dialog")!.showModal());
  await page.fill("#p", "typed");
  await page.click("dialog button");
  await expect(page.getByText("Save in passw0rd?")).toBeVisible();
  await settle(page);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
});

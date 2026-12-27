import { chromium, expect, test } from "@playwright/test";
import { unzipSync } from "fflate";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

test("the release ZIP loads unchanged and opens a local vault", async () => {
  const profile = mkdtempSync(path.join(tmpdir(), "passw0rd-install-"));
  const dir = path.join(profile, "unpacked");
  try {
    const files = unzipSync(readFileSync("dist/passw0rd-extension.zip"));
    expect(Object.keys(files)).toContain("manifest.json");
    for (const [name, data] of Object.entries(files)) {
      const file = path.resolve(dir, name);
      if (!file.startsWith(dir + path.sep)) throw new Error("Unexpected archive path");
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, data);
    }
    const context = await chromium.launchPersistentContext(path.join(profile, "user"), {
      channel: "chromium",
      args: [`--disable-extensions-except=${dir}`, `--load-extension=${dir}`],
    });
    try {
      const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
      const popup = await context.newPage();
      await popup.goto(`chrome-extension://${new URL(worker.url()).host}/popup.html`);
      const master = "local test vault only";
      await popup.getByRole("button", { name: "Use without an account" }).click();
      await popup.getByLabel("Master password", { exact: true }).fill(master);
      await popup.getByRole("button", { name: "Unlock" }).click();
      await popup.getByPlaceholder("Master password again").fill(master);
      await popup.getByRole("button", { name: "Create vault" }).click();
      await expect(popup.getByText("No passwords yet.")).toBeVisible();
      await popup.getByRole("button", { name: "Lock", exact: true }).click();
      await expect(popup.getByLabel("Master password", { exact: true })).toBeVisible();
    } finally {
      await context.close();
    }
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
});

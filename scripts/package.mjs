import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { zipSync } from "fflate";

const root = "apps/extension/dist";
const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
const pkg = JSON.parse(readFileSync("apps/extension/package.json", "utf8"));
if (pkg.version !== manifest.version) throw new Error("Extension version differs from manifest.json");
if (process.env.PASSW0RD_API_URL) throw new Error("Unset PASSW0RD_API_URL before packaging a release");

// Use forward slashes, a stable order and a fixed local date for reproducible ZIPs.
const files = {};
function addDirectory(dir) {
  for (const item of readdirSync(join(root, dir), { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  )) {
    const name = dir + item.name;
    if (item.isDirectory()) addDirectory(name + "/");
    else if (item.isFile()) files[name] = readFileSync(join(root, name));
    else throw new Error("Unexpected file type in build: " + name);
  }
}
addDirectory("");

const bytes = zipSync(files, { level: 9, mtime: new Date(2000, 0, 1) });
const sha = createHash("sha256").update(bytes).digest("hex");
const name = "passw0rd-extension.zip";
mkdirSync("dist", { recursive: true });
writeFileSync(join("dist", name), bytes);
writeFileSync("dist/SHA256SUMS", sha + "  " + name + "\n");
console.log("passw0rd " + manifest.version + "  dist/" + name + "  SHA-256 " + sha);

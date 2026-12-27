// Build script for the passw0rd browser extension.
//
// Bundles popup.js, background.js and content.js with esbuild (popup.js pulls in the Argon2id
// WASM crypto and the API client) and copies the rest into dist/ for Chrome and Firefox.
//
//   PASSW0RD_API_URL=https://api.usepassw0rd.com pnpm build   (default shown)

import { build } from "esbuild";
import { mkdirSync, cpSync, existsSync, readFileSync, rmSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const dist = resolve(__dirname, "dist");
const apiUrl = (process.env.PASSW0RD_API_URL || "https://api.usepassw0rd.com").replace(/\/+$/, "");

rmSync(dist, { recursive: true, force: true });
mkdirSync(resolve(dist, "src"), { recursive: true });
mkdirSync(resolve(dist, "icons"), { recursive: true });

const common = {
  absWorkingDir: __dirname,
  bundle: true,
  format: "esm",
  target: ["chrome121", "firefox153"],
  minify: false,
  legalComments: "none",
  logLevel: "warning",
};

// `"__API_URL__"` is written as a string literal in the sources; swap the whole literal.
const replaceApiUrl = {
  name: "api-url",
  setup(b) {
    b.onLoad({ filter: /src[\\/]session\.js$/ }, async (args) => {
      const { readFile } = await import("node:fs/promises");
      const text = (await readFile(args.path, "utf8")).replaceAll('"__API_URL__"', JSON.stringify(apiUrl));
      return { contents: text, loader: "js" };
    });
  },
};

await build({ ...common, entryPoints: [resolve(__dirname, "src/popup.js")], outfile: resolve(dist, "src/popup.js"), plugins: [replaceApiUrl] });
await build({ ...common, entryPoints: [resolve(__dirname, "src/background.js")], outfile: resolve(dist, "src/background.js"), plugins: [replaceApiUrl] });

// Content scripts cannot be modules.
await build({ ...common, format: "iife", entryPoints: [resolve(__dirname, "src/content.js")], outfile: resolve(dist, "src/content.js") });

for (const file of ["manifest.json", "popup.html", "popup.css"]) {
  cpSync(resolve(__dirname, file), resolve(dist, file));
}

for (const file of ["LICENSE", "THIRD_PARTY_NOTICES.txt"]) {
  cpSync(resolve(__dirname, "../..", file), resolve(dist, file));
}

mkdirSync(resolve(dist, "fonts"), { recursive: true });
cpSync(resolve(__dirname, "../../presskit/passw0rd-zero.woff2"), resolve(dist, "fonts/passw0rd-zero.woff2"));
cpSync(
  resolve(__dirname, "node_modules/@fontsource-variable/atkinson-hyperlegible-next/files/atkinson-hyperlegible-next-latin-wght-normal.woff2"),
  resolve(dist, "fonts/atkinson-hyperlegible-next.woff2"),
);

const manifest = JSON.parse(readFileSync(resolve(dist, "manifest.json"), "utf8"));
for (const icon of Object.values(manifest.icons)) {
  cpSync(resolve(__dirname, icon), resolve(dist, icon));
}
// Browsers reject the whole extension when a file named in the manifest is missing.
const named = [
  ...Object.values(manifest.icons),
  ...Object.values(manifest.action.default_icon),
  manifest.action.default_popup,
  manifest.background.service_worker,
  ...manifest.background.scripts,
  ...manifest.content_scripts.flatMap((c) => c.js),
];
const missing = named.filter((f) => !existsSync(resolve(dist, f)));
if (missing.length > 0) throw new Error(`manifest.json names files that were not built: ${missing.join(", ")}`);

console.log(`✓ Extension built to dist/ (API: ${apiUrl})`);

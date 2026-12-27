# passw0rd for Chrome and Firefox

Save, generate and fill passwords. Keep your vault in this browser or sync encrypted entries through [passw0rd](https://usepassw0rd.com/).

**[Download the extension ZIP](https://github.com/modpotatodotdev/passw0rd-extension/releases/latest/download/passw0rd-extension.zip)** · [Releases and checksums](https://github.com/modpotatodotdev/passw0rd-extension/releases) · [Build from source](#build-from-source)

## Install from GitHub

Use the **passw0rd-extension.zip** release asset from this repository. GitHub’s separate “Source code” archives need a build first. These desktop installs are manual and don't receive store updates.

### Chrome 121 or newer

1. Extract the ZIP into a folder you’ll keep, such as `Documents/passw0rd-extension`.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and select the folder containing `manifest.json`.
4. Open the extensions menu in the toolbar and pin **passw0rd**.

Leave the folder in place. [Chrome's guide to unpacked extensions](https://developer.chrome.com/docs/extensions/get-started/tutorial/hello-world#load-unpacked)

### Firefox 153 or newer

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on** and choose the ZIP directly. If you extracted it, choose `manifest.json` instead.
3. Open **passw0rd** from the extensions menu.

**Repeat after each Firefox restart.** [Temporary installs](https://extensionworkshop.com/documentation/develop/temporary-installation-in-firefox/) are for testing. A permanent install in regular Firefox [requires Mozilla’s signature](https://extensionworkshop.com/documentation/publish/signing-and-distribution-overview/). Use a separate browser profile if you already have the signed extension.

## Try it

Open the toolbar popup. Choose **Use without an account** for a local vault, or sign in on [usepassw0rd.com](https://usepassw0rd.com/) in the same browser profile for sync. Accounts are available to US residents. Enter your master password in the popup. When creating a vault, confirm it a second time.

Click a login field to pick a saved account. Click a new password field to generate a password. After signing in, choose **Save** or **Update** in the top right.

![The passw0rd menu offers two example logins below an email field.](docs/fill.png)

### Update without losing your vault

Keep a separate backup of any local-only passwords. A local vault belongs to the extension in that browser profile. Removing the extension can erase it. A store install or a copy in a different folder may have separate storage.

- **Chrome** — Replace the files in the same folder, then click **Reload** on the passw0rd card in `chrome://extensions`. Refresh open login pages. Keep the extension installed during the update.
- **Firefox** — Restart Firefox and load the new ZIP. Avoid keeping your only copy of a password in a temporary install.

## Build from source

Use Node.js 24 and pnpm 10. The exact pnpm version is pinned in [package.json](package.json). On Windows, use an NTFS drive for the checkout.

```sh
git clone https://github.com/modpotatodotdev/passw0rd-extension.git
cd passw0rd-extension
pnpm install --frozen-lockfile
pnpm build
```

Load **`apps/extension/dist/`** in Chrome or **`apps/extension/dist/manifest.json`** in Firefox. The manifest one level up points at unbundled source files.

To reproduce a release, check out its tag before installing dependencies, leave `PASSW0RD_API_URL` unset, and run `pnpm package`. Compare `dist/SHA256SUMS` against the checksum on that release. The installable archive is `dist/passw0rd-extension.zip`.

## Contribute

Fork the repo and open a pull request against `main`. See [Contributing](CONTRIBUTING.md) for the project layout and test commands. For permissions, known limitations and private security reports, see [Security](SECURITY.md).

## License

modpotato.dev LLC publishes the extension code under the [MIT license](LICENSE). The passw0rd name and logo belong to modpotato.dev LLC. A fork should use its own branding if distributed as a separate product. [Third-party notices](THIRD_PARTY_NOTICES.txt) cover bundled dependencies. The hosted service and server are separate and governed by the [Terms](https://usepassw0rd.com/terms/).

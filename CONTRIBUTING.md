# Contributing to passw0rd

Fork this repository, create a branch, and follow the [build instructions](README.md#build-from-source). Use a fresh browser profile and a local vault with made-up logins. The default build can use a real passw0rd session in the same profile.

## Find the code

| Directory | What lives here |
| --- | --- |
| `apps/extension/src` | The toolbar popup, page UI, background script and session handling |
| `apps/extension` | Manifest, popup markup, styles, icons and esbuild script |
| `packages/client` | API calls, local storage and vault operations |
| `packages/crypto` | Client-side encryption, password generation and test vectors |
| `packages/types` | Shared TypeScript definitions |
| `tests/e2e` | Browser tests with sample forms and a local vault |

After changing the code, run `pnpm build`, reload the extension in the browser and refresh the page you're testing.

## Check a change

```sh
pnpm typecheck
pnpm test
pnpm exec playwright install chromium
pnpm test:e2e
```

On Linux you may need `pnpm exec playwright install --with-deps chromium`. Browser tests build the ZIP first. The install test loads the exact release files. The popup tests add the tabs permission to a disposable copy to simulate opening the toolbar popup. No server, account, API key or private repository is needed.

Open a pull request against `main` and describe the problem, how you tested the change and any effect on permissions or saved data. Include a regression test when possible. For changes to login forms, a minimal example with fake data helps us reproduce the issue. Keep generated bundles and browser profiles out of Git.

Please [report security issues privately](SECURITY.md) before opening a public issue or pull request.

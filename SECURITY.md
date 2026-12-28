# Security

Please send security reports to [support@usepassw0rd.com](mailto:support@usepassw0rd.com). Include the browser and extension versions, the impact and steps to reproduce with a disposable vault. Keep real passwords, vault contents, session cookies, recovery keys and personal data out of reports and public issues.

## What the extension can access

| Access | Purpose |
| --- | --- |
| Content scripts on web pages | Find sign-in fields and offer to generate, fill or save a login. The manifest excludes the passw0rd website and its subdomains. |
| Active tab | Match the current site and fill from the toolbar popup. |
| Cookies and access to `api.usepassw0rd.com` | Read the passw0rd session in this profile and sync encrypted entries when signed in. |
| Storage | Keep settings and the encrypted local vault on this device. Hold unlocked entries and vault keys in browser session memory. |
| Alarms | Lock the vault after 15 minutes of inactivity. |

## Limits

On the development branch, wallet items are stored in the extension’s local storage, encrypted with your vault key. An optional security code must be entered in the toolbar for each card. Wallet items are excluded from password sync and exports. A site can read the code after you choose **Fill with code**. Copying a value exposes it to the system clipboard, which can keep history or sync between devices.

Only fill on sites you trust. A page can read values filled into its forms. Suggestions are limited to the top-level page. In browsers without visibility tracking, including Firefox, the extension cannot detect every case where a page covers an in-page prompt. Use the toolbar popup if a page looks suspicious.

Manual installations need manual updates. Download from [the official releases](https://github.com/modpotatodotdev/passw0rd-extension/releases) or build a reviewed tag yourself. A modified build has access to the passwords you enter into it.

Read the [privacy policy](https://usepassw0rd.com/privacy/) and [security overview](https://usepassw0rd.com/security/) for more about the official client and sync service.

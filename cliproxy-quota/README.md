<p align="center"><b>English</b> · <a href="README.ko.md">한국어</a></p>

<div align="center">
  <h1>cliproxy-quota</h1>
  <p>Puts the accounts of a <a href="https://github.com/router-for-me/CLIProxyAPI">CLIProxyAPI</a> server into <a href="https://github.com/dohwi/pipaya">pipaya</a>'s own limit strip.</p>

  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow?style=flat-square" alt="MIT License" /></a>
    <a href="https://github.com/dohwi/cliproxyapi-plugin-quota-monitor"><img src="https://img.shields.io/badge/Requires-cliproxyapi--plugin--quota--monitor-0EA5E9?style=flat-square" alt="Requires cliproxyapi-plugin-quota-monitor" /></a>
  </p>
</div>

## What it does

pipaya shows how much of each agent-CLI account's plan limit is left in its **limit strip** (header right end; top of the sidebar on a phone) and in the sheet a tile opens. This extension adds the accounts behind a CLIProxyAPI server to the same strip:

- One tile per provider, named `CLIProxy · Claude`, `CLIProxy · Codex`, `CLIProxy · Gemini`, `CLIProxy · Antigravity`, `CLIProxy · Mistral`, beside the app's own CLI tiles (never merged into them). The tile shows the tightest window of its accounts.
- The sheet lists every account with each window the plugin measured: 5-hour, weekly, per-model weekly (`Weekly · opus`), monthly (Mistral's API budget as `Monthly · API`), Antigravity's model pools as groups, and Codex feature limits (GPT Image, Code Review, Spark) as their own groups that never mark the account used up. Codex windows are named by their measured length, so a Pro plan's weekly window (sent in the `primary` slot) reads as weekly, not 5-hour. Claude's pay-as-you-go `overage` row is left out. Reset times included, and Mistral's money budgets also show what was spent of the allowance (`$1.50 / $150`) in a pipaya app that supports it.
- The account CLIProxyAPI is serving now (the plugin's `current_account`, one per provider) leads its tile's usable accounts with a blue frame and a "사용 중" (in use) badge, in a pipaya app that supports it (older apps ignore it).
- Disabled accounts are left out. A failed read keeps the last numbers; nothing unknown is ever shown as 0%.
- Show or hide each tile, and set the low-limit alert, in **Settings → General → 계정 잔량 (Account limits)**. Alerts are raised only for the app's own CLI accounts.
- Problems (no key, rejected key, server error) appear as one line in the status bar.

It draws nothing itself: no Svelte components, no `ui-components` permission.

Replaces **quota-monitor**, which drew its own gauges and also read pipaya's CLI accounts (the app shows those itself now).

## Requirements

- pipaya stable v0.11.2 or later, or a canary with the `account-limits` permission. Older stable clients can keep Quota Monitor.
- A CLIProxyAPI server with the [cliproxyapi-plugin-quota-monitor](https://github.com/dohwi/cliproxyapi-plugin-quota-monitor) plugin (v0.9.12+ for full account names).
- The CLIProxyAPI **management key**.

## Install

Install **CLIProxy Quota** from **Settings → Extensions → Marketplace**, or import `dist/cliproxy-quota.json` from this release.

Configuration:

| Setting | Default | Description |
| --- | :---: | --- |
| `httpOrigin` | empty | Origin of your CLIProxyAPI, for example `http://your-server:8317`. |
| `httpToken` | empty | CLIProxyAPI management key. |
| `language` | `auto` | Language of the status line. `auto` follows the app. |
| `pollSeconds` | empty | Refresh interval in seconds (10–900). Empty follows the server hint (about a minute). |

Nearby turn completions share one refresh. They never delay an earlier poll or shorten a failure backoff. Unchanged results are not sent to the app again.

Coming from quota-monitor: settings do not carry over (a new id). Enter the address and key once, then remove quota-monitor.

## Permissions and security

| Permission | Why |
| --- | --- |
| `account-limits` | Hand the accounts to the app's limit strip. |
| `http-write` | The SDK requires it for authenticated requests. Only `GET` is sent. |
| `events` | Refresh shortly after an agent turn ends. |
| `context` | Read the app's language for the status line. |
| `status` | One status line when something is wrong. |

- Runs in pipaya's sandboxed worker. It only sends `GET <httpOrigin>/v0/management/plugins/quota-monitor/data/accounts`; the host sends it to the address you set and adds the `Authorization: Bearer` header itself, so the key never goes in the URL and the worker cannot send it anywhere else. No cookies, no redirects.
- The worker **can read its own settings, the key included**. It reads the key only to notice when it changes: it never sends, logs or displays it, and remembers a rejected one only as a one-way fingerprint.
- **CLIProxyAPI bans an IP for 30 minutes after five rejected management requests.** A rejected key is never sent again until you change it (or the address).
- Changing the address or key drops the accounts read from the previous server at once, even if the new one cannot be read.
- The management key is stored on the pipaya server (a `secret` field: masked, left out of exports) and shared by its devices.
- Account names (the plugin's `account_name`, else its masked `account`) are shown in the sheet, on your devices only.

## Development

Requires Node.js 26 (`mise install`).

```bash
npm run build   # src/ -> dist/cliproxy-quota.json
npm test
npm run check   # both
```

`src/model.mjs`: snapshot → accounts. `src/extension.js`: polling, backoff, status. `src/i18n.mjs`: the status line in Korean and English.

## License

[MIT](LICENSE) © 2026 dohwi

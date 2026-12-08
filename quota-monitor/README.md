<p align="center"><b>English</b> · <a href="README.ko.md">한국어</a></p>

<div align="center">
  <h1>quota-monitor</h1>
  <p>See how much Claude, GPT and Antigravity quota you have left, right in the <a href="https://github.com/dohwi/pipaya">pipaya</a> header.</p>

  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow?style=flat-square" alt="MIT License" /></a>
    <a href="https://github.com/dohwi/cliproxyapi-plugin-quota-monitor"><img src="https://img.shields.io/badge/Requires-cliproxyapi--plugin--quota--monitor-0EA5E9?style=flat-square" alt="Requires cliproxyapi-plugin-quota-monitor" /></a>
  </p>
</div>

> [!IMPORTANT]
> **Being replaced.** pipaya canary builds show agent-CLI account limits themselves (the limit strip in the header), and
> the CLIProxyAPI accounts come in through [cliproxy-quota](../cliproxy-quota), which draws nothing of its own. On a
> canary app, install that, enter the same address and key, and remove this one. Stable apps keep using this extension
> until account limits reach stable; it gets no new features.

| Header gauges | Hover popover |
| :---: | :---: |
| <img src="docs/preview-desktop.png" alt="Header gauges" width="100%" /> | <img src="docs/preview-hover.png" alt="Hover popover" width="100%" /> |

<sub>Screenshots show the Korean UI. The extension also supports English (see [Language](#language)).</sub>

## What it does

- Shows one ring gauge per provider in the pipaya header on desktop: **Claude**, **GPT (Codex)**, **Mistral** (Vibe monthly allowance and API budget with amounts; needs plugin v0.10.3 or later) and **Antigravity**. On mobile (`≤600px`), moves to a single row at the top of the sidebar right under the pipaya logo. A directly connected Gemini account gets its own gauge too.
- The ring is the **overall remaining quota (%)** computed by your CLIProxyAPI server. It is not a token or cost estimate.
- **Antigravity** shows Gemini and Claude on paid plans with Claude access, and Gemini only on Trial/Free pools without Claude.
- **Only providers you actually have are shown.** With no GPT account, there is no GPT gauge.
- Ring colour: provider colour above 20%, amber at 20% or less, red at 5% or less.
- Hover or focus a gauge to see the weighted overall remaining percentage, per-tier breakdown (when reported by the server), and how long ago it was measured.
- Refreshes on its own every 60 seconds, and again 2.5 seconds after the agent finishes a turn.
- Unknown or failed reads are never shown as 0%. The last good value stays, marked as stale.
- **pipaya agent-CLI accounts** (Settings → Agent CLIs): each signed-in account's plan limits, as its own CLI reports them, appear as **Claude CLI**, **Codex CLI** and **AGY CLI** tiles (mean left per window over the accounts; every account in the popover). Needs a pipaya server with `GET /acp/usage`; older servers simply show no such tiles.

## Requirements

Either source works on its own:

- A [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) server with the [cliproxyapi-plugin-quota-monitor](https://github.com/dohwi/cliproxyapi-plugin-quota-monitor) plugin installed. Use v0.2.1 or later so Antigravity shows Gemini quota.
- The CLIProxyAPI **management key**.
- Or agent-CLI accounts signed in under pipaya Settings → Agent CLIs (no key needed).
- A pipaya client that supports extensions (SDK v1).

## Install

1. Get the package. Download `dist/quota-monitor.json` from this repository, or build it yourself (see [Development](#development)).
2. In pipaya, open **Settings → Extensions → Import package** and choose `dist/quota-monitor.json`.
3. Fill in the settings and save:
   - **CLIProxyAPI address**: the origin only, for example `http://your-server:8317`. No path, no credentials.
   - **Management key**: your CLIProxyAPI management key.
4. Review the requested permissions (`ui-components`, `http-write`, `events`, `context`), approve them and turn on **Quota Monitor**.

> [!WARNING]
> `ui-components` runs this extension's Svelte gauge code **inside the pipaya app, without a sandbox**, so it can reach everything the app holds (chats, server connections, tokens). The polling and your management key stay in the sandboxed worker, and the drawing code does no network or storage access (a test enforces it), but install only builds you trust. Needs pipaya with trusted UI support.

The gauges appear in the header within a few seconds.

> Settings (the management key included) and the on/off switch are stored on the pipaya server. Turn it on once and every device connected to that server runs it.
>
> To update, import the new `quota-monitor.json` again (same ID) and approve any new permissions.

## Usage

- **Read a gauge**: the fuller the ring, the more quota you have left. A grey or empty ring means the value is unknown.
- **Details**: hover (or focus with the keyboard) a gauge to see the remaining percentage, when each 5h/weekly window next resets (e.g. `resets in 2h 15m`, the soonest over the accounts) and `Updated N seconds ago`. Tiles with two or more accounts also list each account as text: its full name (masked on plugin versions before v0.9.12) with its own 5h/weekly remaining (each percentage colored like the CLIProxyAPI quota-monitor dashboard: green at 60% or more, blue at 30%, amber at 10%, red below) and reset times, lowest first; disabled accounts go last and anything past the popover's 20 rows collapses into `+N more accounts`. Antigravity shows Gemini and Claude bars (or Gemini only on pools without Claude).
- **Stale data**: if the server cannot be reached, the last value stays and the popover says so. It recovers by itself.
- **Force a refresh**: finishing an agent turn triggers one. There is no manual button.

### Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| "Set the management key" | The key is empty. Enter it in the extension settings. |
| "The management key was rejected" | Wrong key (401/403). Requests stop until you change the key, which protects you from the server's temporary IP ban after repeated failures. |
| "Check the quota-monitor configuration" | The plugin is installed but not configured on the server. |
| "Waiting for the first quota collection" | The server is still doing its first collection. Retries every 2 seconds. |
| A gauge shows unknown | The server has no `availability` value for it. Update the quota-monitor plugin. |
| No GPT gauge | You have no GPT (Codex) account. This is intended. |
| Antigravity has no Gemini ring | Update the quota-monitor plugin to v0.2.1 or later. |

## Configuration

| Setting | Default | Description |
| --- | :---: | --- |
| `httpOrigin` | empty | Origin of your CLIProxyAPI, for example `http://your-server:8317`. |
| `httpToken` | empty | CLIProxyAPI management key. Leave both empty to show only the agent-CLI accounts. |
| `language` | `auto` | `auto` follows the pipaya UI language and switches with it. You can pin `ko` or `en`. |
| `pollSeconds` | empty | Refresh interval in seconds (10–900). Empty follows the server hint (about 60 seconds). |

### Language

`auto` uses the language pipaya shows (Settings → General → Language; `context` permission) and redraws when you switch it. Unsupported languages fall back to English. Messages are in `src/i18n.mjs`.

## Security

- Polling runs in pipaya's sandboxed Worker, which cannot touch the page or the app's auth token. The gauges are drawn by two Svelte components that run in the app itself (`ui-components`); they only receive plain data from the worker.
- It only sends `GET <httpOrigin>/v0/management/plugins/quota-monitor/data/accounts`. The host adds the `Authorization: Bearer` header itself, so the key never appears in the URL or in extension code. Cookies are not sent and redirects are rejected.
- `http-write` is requested only because the SDK requires it for authenticated requests. This extension never sends anything but GET.
- **The management key is stored on the pipaya server.** Like every other setting, so all devices connected to that server use the same key. As a `secret` field it is masked in the form and left out of configuration exports. With several pipaya servers, enter it once on each. If the key may have leaked, rotate the management key.
- From CLIProxyAPI only overall percentages are used; account names and emails are never displayed.
- `server-api` (high risk) is requested only to read `GET /acp/usage` from the pipaya server; the code calls no other route. The server answers extensions from its cache (it never starts a CLI just for a poll), with each account's public profile name and without CLI error text.

## How it works

```
Providers → CLIProxyAPI + quota-monitor plugin ──GET (management key)──▶ worker (polls) ──▶ Gauge component (draws) ──▶ pipaya header
```

The plugin measures every account and aggregates the tier-weighted remaining quota (`availability`: `claude`, `codex`, `mistral`, `antigravity_gemini`, `antigravity_claude`, plus `antigravity_lite_gemini` — and optional legacy `antigravity_lite_claude` — when full-access and restricted Trial/Free Antigravity pools are mixed, and optional per-tier `tiers`; legacy `antigravity_4_*` / `antigravity_3_8_*` split keys remain supported). The extension labels each Antigravity pool from its official plan tier (for example `Antigravity · AI Ultra`, `Antigravity · AI Pro Trial`, `Antigravity · Free`, or `Antigravity · Trial/Free` when mixed) and maps the server's values to rings and popover rows without recalculating them.

## Development

Requires Node.js 26 (`mise install` sets it up).

```bash
npm run build   # bundles src/ into dist/quota-monitor.json
npm test        # Node built-in test runner
npm run check   # build + test
```

Source layout: `src/extension.js` (lifecycle and polling), `src/model.mjs` (snapshot → gauges), `src/view.mjs` (the plain data handed to the components), `src/components/` (`Gauge.svelte`, `Ring.svelte`: the drawing), `src/i18n.mjs` (messages), `src/logos.mjs` (brand icons).

## License

[MIT](LICENSE) © 2026 dohwi

<p align="center">
  <img src="assets/logo.svg" width="96" height="96" alt="Web PWA" />
</p>

<h1 align="center">Orca Web PWA (<code>web-pwa</code>)</h1>

<p align="center">
  An Orca <code>trusted-worker</code> plugin (no build step, zero runtime dependencies) that wraps local Orca Web in a Tailscale-served HTTPS/WSS reverse proxy and turns it into an installable, custom-named Progressive Web App for Chromebook, Android, iOS, and desktop Chrome.
</p>

## Overview

Orca Desktop serves Orca Web locally over plain HTTP/WS (`http://127.0.0.1:6768/web-index.html`). To install Orca Web as a standalone PWA across devices on your tailnet with a custom app name (defaulting to your machine's device name), `web-pwa` provides:

- **Loopback-only PWA reverse proxy (`127.0.0.1:6769` by default)**:
  - Proxies HTTP assets and bidirectional WebSocket (`Upgrade`) traffic transparently to upstream `127.0.0.1:6768`.
  - Rewrites HTML on `/`, `/index.html`, and `/web-index.html` with HTML-escaped `<title>`, PWA meta tags, `manifest.webmanifest`, Apple touch icon, and a lightweight pass-through Service Worker registration.
  - Serves dynamic `/manifest.webmanifest`, `/sw.js`, `/favicon.ico`, and `/pwa-icons/*` with cache-busted `?v=` URLs, exact PNG dimensions, and safe-zone `maskable` icon framing.
  - Resolves PWA icons in priority order: `customIconPath` > local Orca official icon auto-detection (`useLocalOrcaIcon`, enabled by default) > bundled fallback icons.
- **Device-named or custom PWA identity**:
  - Leaves `appName` blank to automatically use your machine's device name (`Tailscale Self.HostName` first, `os.hostname()` fallback), or set a custom `appName` and `shortName`.
- **Tailscale Serve integration with strict port-collision guard**:
  - Defaults `httpsPort` to `443` for standard installations while allowing any custom HTTPS port (such as `8443`) when `443` is already serving another service.
  - Inspects `tailscale serve status --json` before every change and refuses to overwrite any conflicting port target.
  - Never executes `tailscale serve reset` and never enables `tailscale funnel` (tailnet-private only).
- **Ephemeral `wss://` pairing link helper**:
  - Runs `orca pair --address wss://<dnsName>[:<httpsPort>] --json` on demand to generate an HTTPS pairing link for the PWA origin (`https://<dnsName>[:<httpsPort>]/web-index.html#pairing=...`).
  - Kept strictly in panel memory and never written to `orca.log`, `orca.storage`, or disk.
- **Bilingual UI & status bar (`en` / `ja`)**:
  - Follows Orca UI locale (`language: "auto"`) or pins to English or Japanese.

> **日本語概要**: ローカルの Orca Web (`127.0.0.1:6768`) を `127.0.0.1` 限定のリバースプロキシ経由で PWA 化し（動的 `manifest.webmanifest`・HTML `<title>` / メタタグ注入・透過 WebSocket 中継・最小パススルー SW）、Tailscale Serve 経由で HTTPS/WSS 配信する Orca プラグインです。既定の PWA 表示名にはデバイス名が自動採用され、ポート衝突時は既存設定を上書きせず拒否します（`tailscale serve reset` や `tailscale funnel` は一切実行しません）。

## Architecture

- [`orca-plugin.json`](orca-plugin.json): Manifest v2 (`execution: "trusted-worker"`, `pluginApi: 1`, `engines.orca: ">=1.4.274"`) declaring settings, commands, status bar item, declarative components panel, and minimal capabilities (`settings:own`, `storage:own`, `notifications:show`).
- [`src/config.ts`](src/config.ts): Settings validation/normalization, device-name resolution (`appName` / `shortName`), local Orca icon auto-detection, custom PNG validation, and public HTTPS/WSS URL formatting.
- [`src/png.ts`](src/png.ts): Pure-Node PNG decoder/resizer/encoder (`node:zlib`) generating exact `192x192`, `512x512`, `180x180`, and centered opaque `512x512` maskable icons without external dependencies.
- [`src/proxy.ts`](src/proxy.ts): Zero-dependency `node:http` + `node:net` reverse proxy bound to `127.0.0.1`, HTML title/head injection (`Accept-Encoding: identity` + exact `Content-Length`), live manifest/SW/icon endpoints with `?v=` cache busting, and raw-socket bidirectional WebSocket `Upgrade` relay.
- [`src/tailscale.ts`](src/tailscale.ts): `tailscale status --json` & `tailscale serve status --json` parser, port-collision guard, and per-port `tailscale serve --bg --yes --https=<port>` / `tailscale serve --https=<port> off` manager.
- [`src/pairing.ts`](src/pairing.ts): Wrapper around `orca pair --address wss://... --json` returning ephemeral HTTPS pairing links without logging or persisting tokens.
- [`src/main.ts`](src/main.ts): Orca worker lifecycle (`activate` / `deactivate`), live settings reload, status bar updates, commands, and panel RPC handlers.
- [`src/panel.tsx`](src/panel.tsx): Declarative Orca components panel (`ui: "components"`) with service health, port-conflict alerts, Serve controls, ephemeral pairing link viewer, and PWA install instructions.
- [`src/i18n.ts`](src/i18n.ts): English and Japanese localization dictionaries.

## Installation & Quick Start

```sh
# Install from GitHub or local checkout
orca plugin install https://github.com/itakosu55/orca-plugin-web-pwa

# Enable and approve permissions (use the fingerprint printed by Orca)
orca plugin enable web-pwa --approve <fingerprint>
```

1. Open **Orca Settings -> Plugins -> Web PWA**:
   - Leave `appName` empty to use this host's device name, or set a custom label.
   - If port `443` is already used on this machine (for example, by another Tailscale Serve service), set `httpsPort` to a free port such as `8443`.
2. Open the **Web PWA** panel in Orca's right sidebar (or run **Web PWA: Show Status**).
3. Click **Enable Tailscale Serve** (or opt into `autoManageTailscaleServe: true` in Settings).
4. Open the **Public URL**—or click **Generate WSS Pairing Link**—on your Chromebook, Android, iOS, or desktop browser and install the PWA.

## Installing the PWA on Client Devices

- **ChromeOS / Desktop Chrome**: Open the Public URL (or pairing link) and click the **Install** icon in the address bar (**Cast, save, and share -> Install page as app...**).
- **Android Chrome**: Open the menu and tap **Install app** / **Add to Home screen**.
- **iOS / iPadOS Safari**: Tap **Share -> Add to Home Screen**.

> **Note**: Browsers cache the installed app's launcher name and icon at install time. If you change `appName`, `shortName`, `useLocalOrcaIcon`, or `customIconPath` later, uninstall and re-install the PWA on the client device to refresh its home-screen metadata.

## Icon Resolution Priority

When serving `/manifest.webmanifest`, HTML `<link>` icon tags, `/favicon.ico`, and `/pwa-icons/*`, the proxy resolves the icon source in this order (without redistributing proprietary Orca assets in this MIT repository):

1. **`customIconPath`** (highest priority): If set to an existing, valid PNG file, all required PWA icon sizes (`192x192`, `512x512`, `512x512` maskable, `180x180` Apple touch icon, and `favicon.ico`) are generated from it.
2. **Local Orca official icon (`useLocalOrcaIcon: true`, default)**: Automatically detects the local Orca Desktop official `orca-ide.png` (checking `XDG_DATA_HOME` / `XDG_DATA_DIRS` and standard `/usr/share/icons/hicolor/{512x512,256x256,128x128}/apps/orca-ide.png`, `/usr/share/pixmaps/orca-ide.png`, and standard macOS/Windows install locations) and serves resized PNGs plus a centered, opaque `icon-maskable-512.png` designed for ChromeOS circular masking—without mixing in the globe `icon.svg`.
3. **Bundled fallback icons**: Used when `useLocalOrcaIcon` is `false` or no local Orca icon is found on the host.

## Settings Reference

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `appName` | string | `""` | Custom PWA display name (blank = Tailscale `Self.HostName` or `os.hostname()`). |
| `shortName` | string | `""` | Short name under launcher icons (blank = resolved `appName`). |
| `themeColor` | string | `"#0B1120"` | Hex theme color for HTML meta tag and `manifest.webmanifest`. |
| `backgroundColor` | string | `"#0B1120"` | Hex splash background color for `manifest.webmanifest`. |
| `httpsPort` | integer | `443` | Tailscale Serve HTTPS port (`1`–`65535`; use e.g. `8443` if `443` is busy). |
| `proxyPort` | integer | `6769` | Local loopback (`127.0.0.1`) port for the PWA reverse proxy (`1024`–`65535`). |
| `upstreamPort` | integer | `6768` | Local loopback port where Orca Desktop serves Orca Web (`1`–`65535`). |
| `autoManageTailscaleServe` | boolean | `false` | Opt-in: enable Serve for `httpsPort` on activate and turn off only `httpsPort` on deactivate. |
| `useLocalOrcaIcon` | boolean | `true` | Auto-detect and serve the local Orca Desktop official PNG icon when `customIconPath` is blank. |
| `customIconPath` | string | `""` | Optional local PNG file path to override local Orca and bundled PWA PNG icons. |
| `language` | string | `"auto"` | Display language (`"auto"`, `"en"`, `"ja"`). |
| `orcaCliCommand` | string | `""` | Optional override for the `orca` CLI executable path. |
| `tailscaleCommand` | string | `""` | Optional override for the `tailscale` CLI executable path. |

## Security & Safety Guarantees

- **Loopback isolation**: The proxy binds strictly to `127.0.0.1` (`0.0.0.0` is never used), exposing traffic only through Tailscale Serve.
- **Tailnet-only (no Funnel)**: `tailscale funnel` is never invoked.
- **Port collision guard**: Before enabling or disabling Tailscale Serve, `tailscale serve status --json` is inspected. If `httpsPort` is serving any other target (or has Funnel/TCP rules), the plugin refuses to modify it and never runs `tailscale serve reset`.
- **HTML escaping**: Custom `appName` and `themeColor` values are HTML-escaped before injection into `<title>` and `<meta>` tags.
- **Zero-persistence pairing secrets**: Generated `orca://pair?...` and `#pairing=...` URLs are held only in panel memory and are never written to `orca.log`, `orca.storage`, or disk.

## Development & Testing

```sh
# Refresh Orca TypeScript typings into .orca/types/
orca plugin types .

# Validate manifest and capabilities
orca plugin validate .

# Run unit & integration tests (HTTP, WebSocket Upgrade, Tailscale guard, panel UI)
orca plugin test .

# Validate & render declarative panel check scenarios
orca plugin check .
```

## License

[MIT](LICENSE)

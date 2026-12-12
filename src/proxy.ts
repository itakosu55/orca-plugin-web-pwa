import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildDerivedPwaIconsFromPng,
  buildFaviconIcoFromPng,
  readPngDimensions
} from "./png.ts";
import type { IconSource, UpstreamHealthStatus } from "./protocol.ts";

export interface ProxyRuntimeConfig {
  proxyPort: number;
  upstreamPort: number;
  appName: string;
  shortName: string;
  themeColor: string;
  backgroundColor: string;
  customIconPath: string | null;
  localOrcaIconPath?: string | null;
  iconSource?: IconSource;
}

const HTML_INJECTION_PATHS = new Set(["/", "/index.html", "/web-index.html"]);
const HTML_CONDITIONAL_REQUEST_HEADERS = new Set([
  "if-none-match",
  "if-modified-since",
  "if-match",
  "if-unmodified-since",
  "if-range"
]);
const MAX_HTML_BYTES = 10 * 1024 * 1024;
const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade"
]);

export function resolveAssetsDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "assets");
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function buildManifestJson(config: {
  appName: string;
  shortName: string;
  themeColor: string;
  backgroundColor: string;
  iconVersion?: string;
  iconSizes?: {
    icon192?: string;
    icon512?: string;
    iconMaskable512?: string;
  };
}): string {
  const version = config.iconVersion ?? "default";
  const query = `?v=${encodeURIComponent(version)}`;
  const manifest = {
    id: "/",
    name: config.appName,
    short_name: config.shortName,
    description: `Orca Web (${config.appName})`,
    start_url: "/web-index.html",
    scope: "/",
    display: "standalone",
    background_color: config.backgroundColor,
    theme_color: config.themeColor,
    icons: [
      {
        src: `/pwa-icons/icon-192.png${query}`,
        sizes: config.iconSizes?.icon192 ?? "192x192",
        type: "image/png",
        purpose: "any"
      },
      {
        src: `/pwa-icons/icon-512.png${query}`,
        sizes: config.iconSizes?.icon512 ?? "512x512",
        type: "image/png",
        purpose: "any"
      },
      {
        src: `/pwa-icons/icon-maskable-512.png${query}`,
        sizes: config.iconSizes?.iconMaskable512 ?? "512x512",
        type: "image/png",
        purpose: "maskable"
      }
    ]
  };
  return JSON.stringify(manifest, null, 2);
}

export function buildServiceWorkerJs(): string {
  return [
    "self.addEventListener('install', () => {",
    "  self.skipWaiting();",
    "});",
    "self.addEventListener('activate', (event) => {",
    "  event.waitUntil(self.clients.claim());",
    "});",
    "self.addEventListener('fetch', (event) => {",
    "  if (event.request.method !== 'GET') return;",
    "  if (event.request.cache === 'only-if-cached' && event.request.mode !== 'same-origin') return;",
    "  const url = new URL(event.request.url);",
    "  if (url.origin !== self.location.origin) return;",
    "  event.respondWith(fetch(event.request));",
    "});",
    ""
  ].join("\n");
}

const UPSTREAM_PWA_LINK_RELS = new Set([
  "icon",
  "shortcut",
  "apple-touch-icon",
  "manifest"
]);

function isUpstreamPwaLinkTag(attrsText: string): boolean {
  const attrRe = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(attrsText)) !== null) {
    if (match[1].toLowerCase() !== "rel") {
      continue;
    }
    const rawRel = (match[2] ?? match[3] ?? match[4] ?? "").trim().toLowerCase();
    const tokens = rawRel.split(/\s+/).filter(Boolean);
    if (
      tokens.includes("icon") ||
      tokens.includes("apple-touch-icon") ||
      tokens.includes("manifest") ||
      (tokens.includes("shortcut") && tokens.includes("icon"))
    ) {
      return true;
    }
    if (tokens.some((t) => UPSTREAM_PWA_LINK_RELS.has(t) && t !== "shortcut")) {
      return true;
    }
  }
  return false;
}

function stripUpstreamPwaLinks(html: string): string {
  const lower = html.toLowerCase();
  const parts: string[] = [];
  let i = 0;

  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) {
      parts.push(html.slice(i));
      break;
    }
    if (lt > i) {
      parts.push(html.slice(i, lt));
      i = lt;
    }

    if (lower.startsWith("<!--", i)) {
      const endComment = lower.indexOf("-->", i + 4);
      const endIdx = endComment < 0 ? html.length : endComment + 3;
      parts.push(html.slice(i, endIdx));
      i = endIdx;
      continue;
    }

    const rawTagMatch = /^<(script|style)(?=[\s/>])/i.exec(html.slice(i, i + 16));
    if (rawTagMatch) {
      const tagName = rawTagMatch[1].toLowerCase();
      const openEnd = html.indexOf(">", i);
      if (openEnd < 0) {
        parts.push(html.slice(i));
        break;
      }
      const closeIdx = lower.indexOf(`</${tagName}`, openEnd + 1);
      if (closeIdx < 0) {
        parts.push(html.slice(i));
        break;
      }
      const closeEnd = html.indexOf(">", closeIdx);
      const endIdx = closeEnd < 0 ? html.length : closeEnd + 1;
      parts.push(html.slice(i, endIdx));
      i = endIdx;
      continue;
    }

    if (/^<link(?=[\s/>])/i.test(html.slice(i, i + 8))) {
      let quote: string | null = null;
      let j = i + 5;
      while (j < html.length) {
        const ch = html[j];
        if (quote) {
          if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === ">") {
          break;
        }
        j += 1;
      }
      if (j >= html.length) {
        parts.push(html.slice(i));
        break;
      }
      const attrsText = html.slice(i + 5, j);
      if (isUpstreamPwaLinkTag(attrsText)) {
        i = j + 1;
        while (i < html.length && (html[i] === " " || html[i] === "\t")) {
          i += 1;
        }
        if (html[i] === "\r") i += 1;
        if (html[i] === "\n") i += 1;
        continue;
      }
      parts.push(html.slice(i, j + 1));
      i = j + 1;
      continue;
    }

    parts.push("<");
    i += 1;
  }

  return parts.join("");
}

export function rewriteHtmlForPwa(
  html: string,
  config: {
    appName: string;
    themeColor: string;
    iconSource?: IconSource;
    iconVersion?: string;
    iconSizes?: {
      icon192?: string;
      icon512?: string;
      appleTouchIcon?: string;
    };
  }
): string {
  const escapedName = escapeHtml(config.appName);
  const escapedTheme = escapeHtml(config.themeColor);
  const titleTag = `<title>${escapedName}</title>`;
  const iconSource = config.iconSource ?? "bundled";
  const version = config.iconVersion ?? "default";
  const query = `?v=${encodeURIComponent(version)}`;
  const size192 = escapeHtml(config.iconSizes?.icon192 ?? "192x192");
  const size512 = escapeHtml(config.iconSizes?.icon512 ?? "512x512");
  const sizeApple = escapeHtml(config.iconSizes?.appleTouchIcon ?? "180x180");

  let hasTitle = false;
  let updated = html.replace(/<title\b[^>]*>[\s\S]*?<\/title>/i, () => {
    hasTitle = true;
    return titleTag;
  });

  // Remove any upstream icon/manifest links so our active PWA icons take precedence cleanly.
  updated = stripUpstreamPwaLinks(updated);

  const iconLinks =
    iconSource === "bundled"
      ? [
          `<link rel="icon" type="image/svg+xml" href="./pwa-icons/icon.svg${query}" />`,
          `<link rel="icon" type="image/png" sizes="${size192}" href="./pwa-icons/icon-192.png${query}" />`,
          `<link rel="apple-touch-icon" sizes="${sizeApple}" href="./pwa-icons/apple-touch-icon.png${query}" />`
        ]
      : [
          `<link rel="icon" type="image/png" sizes="${size192}" href="./pwa-icons/icon-192.png${query}" />`,
          `<link rel="icon" type="image/png" sizes="${size512}" href="./pwa-icons/icon-512.png${query}" />`,
          `<link rel="apple-touch-icon" sizes="${sizeApple}" href="./pwa-icons/apple-touch-icon.png${query}" />`
        ];

  const injectedLines = [
    ...(hasTitle ? [] : [titleTag]),
    `<meta name="application-name" content="${escapedName}" />`,
    `<meta name="apple-mobile-web-app-capable" content="yes" />`,
    `<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />`,
    `<meta name="apple-mobile-web-app-title" content="${escapedName}" />`,
    `<meta name="theme-color" content="${escapedTheme}" />`,
    `<link rel="manifest" href="./manifest.webmanifest${query}" />`,
    ...iconLinks,
    `<script>if ('serviceWorker' in navigator) { navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {}); }</script>`
  ];
  const injection = `${injectedLines.join("\n    ")}\n  `;

  if (/<\/head>/i.test(updated)) {
    updated = updated.replace(/<\/head>/i, () => `${injection}</head>`);
  } else if (/<\/body>/i.test(updated)) {
    updated = updated.replace(/<\/body>/i, () => `${injection}</body>`);
  } else {
    updated = `${updated}\n${injection}`;
  }

  return updated;
}

interface StaticAssetMap {
  faviconIco: Buffer;
  iconSvg: Buffer;
  icon192: Buffer;
  icon512: Buffer;
  iconMaskable512: Buffer;
  appleTouchIcon: Buffer;
}

interface ActiveIconAssets {
  cacheKey: string;
  iconSource: IconSource;
  versionHash: string;
  faviconIco: Buffer;
  iconSvg: Buffer | null;
  icon192: Buffer;
  icon512: Buffer;
  iconMaskable512: Buffer;
  appleTouchIcon: Buffer;
  sizes: {
    icon192: string;
    icon512: string;
    iconMaskable512: string;
    appleTouchIcon: string;
  };
}

function formatPngSize(buf: Buffer, fallback: string): string {
  const dims = readPngDimensions(buf);
  return dims ? `${dims.width}x${dims.height}` : fallback;
}

function resolveEffectiveIconCandidates(
  config: ProxyRuntimeConfig
): Array<{ iconSource: Exclude<IconSource, "bundled">; filePath: string }> {
  const candidates: Array<{ iconSource: Exclude<IconSource, "bundled">; filePath: string }> = [];
  if (config.customIconPath) {
    candidates.push({ iconSource: "custom", filePath: config.customIconPath });
  }
  if (config.localOrcaIconPath && config.iconSource !== "bundled") {
    candidates.push({ iconSource: "local_orca", filePath: config.localOrcaIconPath });
  }
  return candidates;
}

function loadAssetsFromDisk(assetsDir: string): StaticAssetMap {
  const icon192 = fs.readFileSync(path.join(assetsDir, "pwa-icon-192.png"));
  return {
    faviconIco: buildFaviconIcoFromPng(icon192),
    iconSvg: fs.readFileSync(path.join(assetsDir, "pwa-icon.svg")),
    icon192,
    icon512: fs.readFileSync(path.join(assetsDir, "pwa-icon-512.png")),
    iconMaskable512: fs.readFileSync(path.join(assetsDir, "pwa-icon-maskable-512.png")),
    appleTouchIcon: fs.readFileSync(path.join(assetsDir, "apple-touch-icon.png"))
  };
}

function buildFilteredRequestHeaders(
  incoming: http.IncomingHttpHeaders,
  forceIdentityEncoding: boolean
): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  const connectionTokens = new Set<string>();
  const rawConn = incoming.connection;
  const connValues = Array.isArray(rawConn) ? rawConn : rawConn ? [rawConn] : [];
  for (const val of connValues) {
    for (const token of val.split(",")) {
      const normalized = token.trim().toLowerCase();
      if (normalized) {
        connectionTokens.add(normalized);
      }
    }
  }

  for (const [key, value] of Object.entries(incoming)) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || connectionTokens.has(lower)) {
      continue;
    }
    if (forceIdentityEncoding && HTML_CONDITIONAL_REQUEST_HEADERS.has(lower)) {
      continue;
    }
    if (value !== undefined) {
      out[key] = value;
    }
  }
  if (forceIdentityEncoding) {
    out["accept-encoding"] = "identity";
  }
  return out;
}

function buildFilteredResponseHeaders(
  upstream: http.IncomingHttpHeaders
): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(upstream)) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) {
      continue;
    }
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

function formatRawUpgradeRequest(req: http.IncomingMessage): string {
  const lines: string[] = [`${req.method ?? "GET"} ${req.url ?? "/"} HTTP/${req.httpVersion}`];
  const raw = req.rawHeaders;
  for (let i = 0; i + 1 < raw.length; i += 2) {
    lines.push(`${raw[i]}: ${raw[i + 1]}`);
  }
  lines.push("", "");
  return lines.join("\r\n");
}

export class PwaReverseProxy {
  private config: ProxyRuntimeConfig;
  private readonly assets: StaticAssetMap;
  private readonly logger: (msg: string) => void;
  private cachedIcons: ActiveIconAssets | null = null;
  private readonly versionedIconSets = new Map<string, ActiveIconAssets>();
  private server: http.Server | null = null;
  private startingServer: http.Server | null = null;
  private startPromise: Promise<void> | null = null;
  private stopGeneration = 0;
  private readonly activeSockets = new Set<net.Socket>();
  private boundPort: number | null = null;
  private lastError: string | null = null;

  constructor(
    initialConfig: ProxyRuntimeConfig,
    options: { assetsDir?: string; logger?: (msg: string) => void } = {}
  ) {
    this.config = { ...initialConfig };
    this.assets = loadAssetsFromDisk(options.assetsDir ?? resolveAssetsDir());
    this.logger = options.logger ?? (() => {});
  }

  getConfig(): ProxyRuntimeConfig {
    return { ...this.config };
  }

  isRunning(): boolean {
    return Boolean(this.server?.listening);
  }

  getBoundPort(): number | null {
    return this.boundPort;
  }

  getLastError(): string | null {
    return this.lastError;
  }

  async start(): Promise<void> {
    if (this.server?.listening && this.boundPort === this.config.proxyPort) {
      return;
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    const run = (async () => {
      const targetPort = this.config.proxyPort;
      await this.stopInternal();
      const startGen = this.stopGeneration;

      const server = http.createServer((req, res) => {
        this.handleHttpRequest(req, res);
      });
      this.startingServer = server;

      server.on("connection", (socket) => {
        this.trackSocket(socket);
      });

      server.on("upgrade", (req, socket, head) => {
        this.handleUpgrade(req, socket, head);
      });

      server.on("clientError", (err, socket) => {
        if (!socket.destroyed) {
          socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
        }
        this.logger(`Proxy clientError: ${err.message}`);
      });

      try {
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const finish = (err?: Error) => {
            if (settled) return;
            settled = true;
            server.removeListener("listening", onListening);
            server.removeListener("error", onError);
            server.removeListener("close", onClose);
            if (err) {
              this.lastError = err.message;
              reject(err);
            } else {
              resolve();
            }
          };
          const onError = (err: Error) => finish(err);
          const onClose = () => finish(new Error("Proxy startup aborted"));
          const onListening = () => {
            const addr = server.address();
            this.boundPort =
              addr && typeof addr === "object" ? addr.port : targetPort;
            this.lastError = null;
            finish();
          };
          server.once("error", onError);
          server.once("close", onClose);
          server.once("listening", onListening);
          server.listen(targetPort, "127.0.0.1");
        });
      } finally {
        if (this.startingServer === server) {
          this.startingServer = null;
        }
      }

      if (startGen !== this.stopGeneration) {
        await this.closeServerInstance(server);
        this.boundPort = null;
        return;
      }

      server.on("error", (err) => {
        this.lastError = err.message;
        this.logger(`Proxy server error: ${err.message}`);
      });

      this.server = server;
    })();

    this.startPromise = run;
    try {
      await run;
    } finally {
      if (this.startPromise === run) {
        this.startPromise = null;
      }
    }
  }

  private async closeServerInstance(server: http.Server): Promise<void> {
    await new Promise<void>((resolve) => {
      try {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections?.();
      } catch {
        resolve();
      }
    });
  }

  private async stopInternal(): Promise<void> {
    this.stopGeneration += 1;
    const active = this.server;
    const starting = this.startingServer;
    this.server = null;
    this.startingServer = null;
    this.boundPort = null;

    for (const socket of this.activeSockets) {
      try {
        socket.destroy();
      } catch {
        // Ignore socket cleanup errors.
      }
    }
    this.activeSockets.clear();

    if (starting && starting !== active) {
      await this.closeServerInstance(starting);
    }
    if (active) {
      await this.closeServerInstance(active);
    }
  }

  async stop(): Promise<void> {
    const inflight = this.startPromise;
    await this.stopInternal();
    if (inflight) {
      await inflight.catch(() => {});
    }
  }

  async updateConfig(next: ProxyRuntimeConfig): Promise<void> {
    const prevConfig: ProxyRuntimeConfig = {
      ...this.config,
      proxyPort: this.boundPort ?? this.config.proxyPort
    };
    const wasRunning = this.isRunning();
    const portChanged =
      next.proxyPort === 0
        ? !wasRunning
        : next.proxyPort !== this.boundPort;
    this.config = { ...next };

    if (!this.server || !this.server.listening || portChanged) {
      try {
        await this.start();
      } catch (err) {
        if (wasRunning && portChanged) {
          this.config = prevConfig;
          try {
            await this.start();
          } catch {
            // Keep original failure if rollback also fails.
          }
        }
        throw err;
      }
    }
  }

  private trackSocket(socket: net.Socket): void {
    this.activeSockets.add(socket);
    socket.once("close", () => {
      this.activeSockets.delete(socket);
    });
  }

  private getBundledIconAssets(cacheKey: string): ActiveIconAssets {
    const hash = createHash("sha256")
      .update("bundled\0")
      .update(this.assets.icon192)
      .update(this.assets.icon512)
      .update(this.assets.iconMaskable512)
      .update(this.assets.appleTouchIcon)
      .update(this.assets.iconSvg)
      .update(this.assets.faviconIco)
      .digest("hex")
      .slice(0, 10);

    return {
      cacheKey,
      iconSource: "bundled",
      versionHash: hash,
      faviconIco: this.assets.faviconIco,
      iconSvg: this.assets.iconSvg,
      icon192: this.assets.icon192,
      icon512: this.assets.icon512,
      iconMaskable512: this.assets.iconMaskable512,
      appleTouchIcon: this.assets.appleTouchIcon,
      sizes: {
        icon192: formatPngSize(this.assets.icon192, "192x192"),
        icon512: formatPngSize(this.assets.icon512, "512x512"),
        iconMaskable512: formatPngSize(this.assets.iconMaskable512, "512x512"),
        appleTouchIcon: formatPngSize(this.assets.appleTouchIcon, "180x180")
      }
    };
  }

  private rememberVersionedIconSet(assets: ActiveIconAssets): void {
    this.versionedIconSets.delete(assets.versionHash);
    this.versionedIconSets.set(assets.versionHash, assets);
    while (this.versionedIconSets.size > 6) {
      const oldestKey = this.versionedIconSets.keys().next().value;
      if (oldestKey === undefined) break;
      this.versionedIconSets.delete(oldestKey);
    }
  }

  private resolveActiveIconAssets(config: ProxyRuntimeConfig = this.config): ActiveIconAssets {
    const candidates = resolveEffectiveIconCandidates(config);
    const maxIconBytes = 10 * 1024 * 1024;

    for (const candidate of candidates) {
      try {
        const stat = fs.statSync(candidate.filePath);
        if (!stat.isFile()) {
          throw new Error("path is not a regular file");
        }
        if (stat.size < 33 || stat.size > maxIconBytes) {
          throw new Error("file size must be between 33 bytes and 10 MiB");
        }
        const cacheKey = `${candidate.iconSource}\0${candidate.filePath}\0${config.backgroundColor}\0${stat.dev}\0${stat.ino}\0${stat.mtimeMs}\0${stat.ctimeMs}\0${stat.size}`;
        if (this.cachedIcons && this.cachedIcons.cacheKey === cacheKey) {
          return this.cachedIcons;
        }

        const sourceBuf = fs.readFileSync(candidate.filePath);
        const derived = buildDerivedPwaIconsFromPng(sourceBuf, {
          backgroundColor: config.backgroundColor
        });
        const versionHash = createHash("sha256")
          .update(candidate.iconSource)
          .update("\0")
          .update(sourceBuf)
          .update("\0")
          .update(config.backgroundColor)
          .digest("hex")
          .slice(0, 10);

        const active: ActiveIconAssets = {
          cacheKey,
          iconSource: candidate.iconSource,
          versionHash,
          faviconIco: derived.faviconIco,
          iconSvg: null,
          icon192: derived.icon192,
          icon512: derived.icon512,
          iconMaskable512: derived.iconMaskable512,
          appleTouchIcon: derived.appleTouchIcon,
          sizes: derived.sizes
        };
        this.cachedIcons = active;
        this.rememberVersionedIconSet(active);
        return active;
      } catch (err) {
        this.logger(
          `Failed to load ${candidate.iconSource} icon from ${candidate.filePath}; trying next fallback: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    }

    const bundledKey = `bundled\0${config.backgroundColor}`;
    if (this.cachedIcons && this.cachedIcons.cacheKey === bundledKey) {
      return this.cachedIcons;
    }
    const bundled = this.getBundledIconAssets(bundledKey);
    this.cachedIcons = bundled;
    this.rememberVersionedIconSet(bundled);
    return bundled;
  }

  private tryServePwaAsset(
    pathname: string,
    searchParams: URLSearchParams,
    method: string,
    res: http.ServerResponse
  ): boolean {
    const isHead = method === "HEAD";
    if (method !== "GET" && !isHead) {
      return false;
    }

    const sendBuffer = (
      body: Buffer,
      contentType: string,
      extraHeaders: http.OutgoingHttpHeaders = {}
    ): true => {
      res.writeHead(200, {
        "Content-Type": contentType,
        "Content-Length": String(body.length),
        "Cache-Control": "no-cache",
        ...extraHeaders
      });
      res.end(isHead ? undefined : body);
      return true;
    };

    if (pathname === "/sw.js") {
      return sendBuffer(
        Buffer.from(buildServiceWorkerJs(), "utf8"),
        "application/javascript; charset=utf-8",
        { "Service-Worker-Allowed": "/" }
      );
    }

    if (
      pathname !== "/manifest.webmanifest" &&
      pathname !== "/favicon.ico" &&
      pathname !== "/pwa-icons/icon.svg" &&
      pathname !== "/pwa-icons/icon-192.png" &&
      pathname !== "/pwa-icons/icon-512.png" &&
      pathname !== "/pwa-icons/icon-maskable-512.png" &&
      pathname !== "/pwa-icons/apple-touch-icon.png"
    ) {
      return false;
    }

    const currentIcons = this.resolveActiveIconAssets(this.config);
    const requestedVersion = searchParams.get("v");
    let activeIcons: ActiveIconAssets = currentIcons;
    if (requestedVersion && requestedVersion !== currentIcons.versionHash) {
      const pinned = this.versionedIconSets.get(requestedVersion);
      if (pinned) {
        activeIcons = pinned;
      } else {
        res.writeHead(302, {
          Location: `${pathname}?v=${encodeURIComponent(currentIcons.versionHash)}`,
          "Cache-Control": "no-cache"
        });
        res.end();
        return true;
      }
    }

    switch (pathname) {
      case "/manifest.webmanifest":
        return sendBuffer(
          Buffer.from(
            buildManifestJson({
              ...this.config,
              iconVersion: activeIcons.versionHash,
              iconSizes: activeIcons.sizes
            }),
            "utf8"
          ),
          "application/manifest+json; charset=utf-8"
        );
      case "/favicon.ico":
        return sendBuffer(activeIcons.faviconIco, "image/x-icon");
      case "/pwa-icons/icon.svg":
        if (!activeIcons.iconSvg) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end(isHead ? undefined : "Not Found");
          return true;
        }
        return sendBuffer(activeIcons.iconSvg, "image/svg+xml; charset=utf-8");
      case "/pwa-icons/icon-192.png":
        return sendBuffer(activeIcons.icon192, "image/png");
      case "/pwa-icons/icon-512.png":
        return sendBuffer(activeIcons.icon512, "image/png");
      case "/pwa-icons/icon-maskable-512.png":
        return sendBuffer(activeIcons.iconMaskable512, "image/png");
      case "/pwa-icons/apple-touch-icon.png":
        return sendBuffer(activeIcons.appleTouchIcon, "image/png");
      default:
        return false;
    }
  }

  private handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const rawUrl = req.url ?? "/";
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl, "http://127.0.0.1");
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Bad Request");
      return;
    }

    const method = (req.method ?? "GET").toUpperCase();
    if (this.tryServePwaAsset(parsedUrl.pathname, parsedUrl.searchParams, method, res)) {
      return;
    }

    const isHtmlCandidate = method === "GET" && HTML_INJECTION_PATHS.has(parsedUrl.pathname);
    const snapshotConfig = { ...this.config };

    const upstreamReq = http.request(
      {
        hostname: "127.0.0.1",
        port: snapshotConfig.upstreamPort,
        method,
        path: rawUrl,
        headers: buildFilteredRequestHeaders(req.headers, isHtmlCandidate),
        timeout: 30_000
      },
      (upstreamRes) => {
        const statusCode = upstreamRes.statusCode ?? 502;
        const contentType = String(upstreamRes.headers["content-type"] ?? "").toLowerCase();
        const contentEncoding = String(upstreamRes.headers["content-encoding"] ?? "")
          .trim()
          .toLowerCase();
        const canRewriteHtml =
          isHtmlCandidate &&
          statusCode === 200 &&
          contentType.includes("text/html") &&
          (!contentEncoding || contentEncoding === "identity");

        if (!canRewriteHtml) {
          res.writeHead(
            statusCode,
            upstreamRes.statusMessage,
            buildFilteredResponseHeaders(upstreamRes.headers)
          );
          upstreamRes.pipe(res);
          upstreamRes.on("error", (err) => {
            if (!res.writableEnded) {
              res.destroy(err);
            }
          });
          return;
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let overflowed = false;

        upstreamRes.on("data", (chunk: Buffer) => {
          totalBytes += chunk.length;
          if (totalBytes > MAX_HTML_BYTES) {
            overflowed = true;
            upstreamRes.destroy();
            if (!res.headersSent) {
              res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
              res.end("Upstream HTML response exceeded maximum rewrite size.");
            }
            return;
          }
          chunks.push(chunk);
        });

        upstreamRes.on("end", () => {
          if (overflowed || res.writableEnded) {
            return;
          }
          const originalHtml = Buffer.concat(chunks).toString("utf8");
          const activeIcons = this.resolveActiveIconAssets(snapshotConfig);
          const rewritten = rewriteHtmlForPwa(originalHtml, {
            appName: snapshotConfig.appName,
            themeColor: snapshotConfig.themeColor,
            iconSource: activeIcons.iconSource,
            iconVersion: activeIcons.versionHash,
            iconSizes: activeIcons.sizes
          });
          const outBuf = Buffer.from(rewritten, "utf8");
          const outHeaders = buildFilteredResponseHeaders(upstreamRes.headers);
          for (const h of [
            "content-encoding",
            "content-length",
            "etag",
            "last-modified"
          ]) {
            for (const key of Object.keys(outHeaders)) {
              if (key.toLowerCase() === h) {
                delete outHeaders[key];
              }
            }
          }
          outHeaders["Content-Length"] = String(outBuf.length);
          res.writeHead(statusCode, upstreamRes.statusMessage, outHeaders);
          res.end(outBuf);
        });

        upstreamRes.on("error", (err) => {
          if (!res.headersSent) {
            res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
            res.end(`Upstream response error: ${err.message}`);
          } else if (!res.writableEnded) {
            res.destroy(err);
          }
        });
      }
    );

    upstreamReq.on("timeout", () => {
      upstreamReq.destroy(new Error("Upstream request timed out"));
    });

    upstreamReq.on("error", (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(`Bad Gateway: ${err.message}`);
      } else if (!res.writableEnded) {
        res.destroy(err);
      }
    });

    res.on("close", () => {
      if (!res.writableEnded) {
        upstreamReq.destroy();
      }
    });

    req.pipe(upstreamReq);
  }

  private handleUpgrade(
    req: http.IncomingMessage,
    clientSocket: net.Socket,
    head: Buffer
  ): void {
    this.trackSocket(clientSocket);
    const upstreamSocket = net.connect({
      host: "127.0.0.1",
      port: this.config.upstreamPort
    });
    this.trackSocket(upstreamSocket);

    clientSocket.setNoDelay(true);
    upstreamSocket.setNoDelay(true);

    let connected = false;
    const cleanupBoth = () => {
      if (!clientSocket.destroyed) {
        clientSocket.destroy();
      }
      if (!upstreamSocket.destroyed) {
        upstreamSocket.destroy();
      }
    };

    upstreamSocket.once("connect", () => {
      connected = true;
      upstreamSocket.write(formatRawUpgradeRequest(req));
      if (head.length > 0) {
        upstreamSocket.write(head);
      }
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    });

    upstreamSocket.on("error", (err) => {
      if (!connected && !clientSocket.destroyed) {
        clientSocket.end(
          `HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nUpstream WebSocket unavailable: ${err.message}`
        );
      }
      cleanupBoth();
    });

    clientSocket.on("error", cleanupBoth);
    upstreamSocket.on("close", () => {
      if (!clientSocket.destroyed) {
        clientSocket.destroy();
      }
    });
    clientSocket.on("close", () => {
      if (!upstreamSocket.destroyed) {
        upstreamSocket.destroy();
      }
    });
  }
}

export async function checkUpstreamHealth(
  upstreamPort: number,
  timeoutMs = 2500
): Promise<UpstreamHealthStatus> {
  const url = `http://127.0.0.1:${upstreamPort}/web-index.html`;
  const checkedAtMs = Date.now();

  return new Promise<UpstreamHealthStatus>((resolve) => {
    let settled = false;
    const finish = (result: UpstreamHealthStatus) => {
      if (!settled) {
        settled = true;
        resolve(result);
      }
    };

    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: upstreamPort,
        method: "GET",
        path: "/web-index.html",
        headers: { "accept-encoding": "identity" },
        timeout: timeoutMs
      },
      (res) => {
        res.resume();
        const statusCode = res.statusCode ?? null;
        finish({
          reachable: statusCode !== null && statusCode >= 200 && statusCode < 400,
          url,
          statusCode,
          error: null,
          checkedAtMs
        });
      }
    );

    req.on("timeout", () => {
      req.destroy(new Error("Upstream health probe timed out"));
    });

    req.on("error", (err) => {
      finish({
        reachable: false,
        url,
        statusCode: null,
        error: err.message,
        checkedAtMs
      });
    });

    req.end();
  });
}

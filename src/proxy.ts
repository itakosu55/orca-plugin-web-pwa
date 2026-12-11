import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { UpstreamHealthStatus } from "./protocol.ts";

export interface ProxyRuntimeConfig {
  proxyPort: number;
  upstreamPort: number;
  appName: string;
  shortName: string;
  themeColor: string;
  backgroundColor: string;
  customIconPath: string | null;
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
}): string {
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
        src: "/pwa-icons/icon-192.png",
        sizes: "192x192",
        type: "image/png",
        purpose: "any"
      },
      {
        src: "/pwa-icons/icon-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "any"
      },
      {
        src: "/pwa-icons/icon-maskable-512.png",
        sizes: "512x512",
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

export function rewriteHtmlForPwa(
  html: string,
  config: { appName: string; themeColor: string }
): string {
  const escapedName = escapeHtml(config.appName);
  const escapedTheme = escapeHtml(config.themeColor);
  const titleTag = `<title>${escapedName}</title>`;

  let hasTitle = false;
  let updated = html.replace(/<title\b[^>]*>[\s\S]*?<\/title>/i, () => {
    hasTitle = true;
    return titleTag;
  });

  const injectedLines = [
    ...(hasTitle ? [] : [titleTag]),
    `<meta name="application-name" content="${escapedName}" />`,
    `<meta name="apple-mobile-web-app-capable" content="yes" />`,
    `<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />`,
    `<meta name="apple-mobile-web-app-title" content="${escapedName}" />`,
    `<meta name="theme-color" content="${escapedTheme}" />`,
    `<link rel="manifest" href="./manifest.webmanifest" />`,
    `<link rel="icon" type="image/svg+xml" href="./pwa-icons/icon.svg" />`,
    `<link rel="icon" type="image/png" sizes="192x192" href="./pwa-icons/icon-192.png" />`,
    `<link rel="apple-touch-icon" sizes="180x180" href="./pwa-icons/apple-touch-icon.png" />`,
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
  favicon: Buffer;
  iconSvg: Buffer;
  icon192: Buffer;
  icon512: Buffer;
  iconMaskable512: Buffer;
  appleTouchIcon: Buffer;
}

function loadAssetsFromDisk(assetsDir: string): StaticAssetMap {
  return {
    favicon: fs.readFileSync(path.join(assetsDir, "favicon.ico")),
    iconSvg: fs.readFileSync(path.join(assetsDir, "pwa-icon.svg")),
    icon192: fs.readFileSync(path.join(assetsDir, "pwa-icon-192.png")),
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

  private readPngIcon(fallback: Buffer): Buffer {
    const customPath = this.config.customIconPath;
    if (!customPath) {
      return fallback;
    }
    try {
      return fs.readFileSync(customPath);
    } catch {
      return fallback;
    }
  }

  private tryServePwaAsset(
    pathname: string,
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

    switch (pathname) {
      case "/manifest.webmanifest":
        return sendBuffer(
          Buffer.from(buildManifestJson(this.config), "utf8"),
          "application/manifest+json; charset=utf-8"
        );
      case "/sw.js":
        return sendBuffer(
          Buffer.from(buildServiceWorkerJs(), "utf8"),
          "application/javascript; charset=utf-8",
          { "Service-Worker-Allowed": "/" }
        );
      case "/favicon.ico":
        return sendBuffer(this.assets.favicon, "image/x-icon");
      case "/pwa-icons/icon.svg":
        return sendBuffer(this.assets.iconSvg, "image/svg+xml; charset=utf-8");
      case "/pwa-icons/icon-192.png":
        return sendBuffer(this.readPngIcon(this.assets.icon192), "image/png");
      case "/pwa-icons/icon-512.png":
        return sendBuffer(this.readPngIcon(this.assets.icon512), "image/png");
      case "/pwa-icons/icon-maskable-512.png":
        return sendBuffer(this.readPngIcon(this.assets.iconMaskable512), "image/png");
      case "/pwa-icons/apple-touch-icon.png":
        return sendBuffer(this.readPngIcon(this.assets.appleTouchIcon), "image/png");
      default:
        return false;
    }
  }

  private handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const rawUrl = req.url ?? "/";
    let pathname = "/";
    try {
      pathname = new URL(rawUrl, "http://127.0.0.1").pathname;
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Bad Request");
      return;
    }

    const method = (req.method ?? "GET").toUpperCase();
    if (this.tryServePwaAsset(pathname, method, res)) {
      return;
    }

    const isHtmlCandidate = method === "GET" && HTML_INJECTION_PATHS.has(pathname);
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
          const rewritten = rewriteHtmlForPwa(originalHtml, snapshotConfig);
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

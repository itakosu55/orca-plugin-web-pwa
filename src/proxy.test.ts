import { assert, describe, test } from "orca/testing";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { decodePngRgba, encodePngRgba, PNG_SIGNATURE, readPngDimensions } from "./png.ts";
import {
  buildManifestJson,
  buildServiceWorkerJs,
  escapeHtml,
  PwaReverseProxy,
  rewriteHtmlForPwa
} from "./proxy.ts";

function assertValidFaviconIco(ico: Buffer): void {
  assert.ok(ico.length > 22);
  assert.equal(ico.readUInt16LE(0), 0);
  assert.equal(ico.readUInt16LE(2), 1);
  assert.equal(ico.readUInt16LE(4), 1);
  assert.equal(ico[6], 32);
  assert.equal(ico[7], 32);
  assert.equal(ico[8], 0);
  assert.equal(ico[9], 0);
  assert.equal(ico.readUInt16LE(10), 1);
  assert.equal(ico.readUInt16LE(12), 32);
  assert.equal(ico.readUInt32LE(14), ico.length - 22);
  assert.equal(ico.readUInt32LE(18), 22);
  const embedded = ico.subarray(22);
  assert.equal(embedded.subarray(0, 8).equals(PNG_SIGNATURE), true);
  assert.deepEqual(readPngDimensions(embedded), { width: 32, height: 32 });
}

function httpGet(
  port: number,
  reqPath: string,
  headers: Record<string, string> = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method: "GET",
        path: reqPath,
        headers: {
          connection: "close",
          ...headers
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks)
          });
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

function encodeWsFrame(opcode: number, payload: Buffer, masked: boolean): Buffer {
  const len = payload.length;
  const maskBytes = masked ? Buffer.from([0x12, 0x34, 0x56, 0x78]) : Buffer.alloc(0);
  let header: Buffer;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, (masked ? 0x80 : 0) | len]);
  } else {
    header = Buffer.from([0x80 | opcode, (masked ? 0x80 : 0) | 126, (len >> 8) & 0xff, len & 0xff]);
  }
  const outPayload = Buffer.from(payload);
  if (masked) {
    for (let i = 0; i < outPayload.length; i += 1) {
      outPayload[i] ^= maskBytes[i % 4];
    }
  }
  return Buffer.concat([header, maskBytes, outPayload]);
}

function decodeWsFrame(buf: Buffer): { opcode: number; payload: Buffer; totalBytes: number } | null {
  if (buf.length < 2) return null;
  const opcode = buf[0] & 0x0f;
  const isMasked = (buf[1] & 0x80) !== 0;
  let len = buf[1] & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buf.length < 4) return null;
    len = (buf[2] << 8) | buf[3];
    offset = 4;
  }
  const maskOffset = isMasked ? 4 : 0;
  if (buf.length < offset + maskOffset + len) return null;
  const payload = Buffer.from(buf.subarray(offset + maskOffset, offset + maskOffset + len));
  if (isMasked) {
    const mask = buf.subarray(offset, offset + 4);
    for (let i = 0; i < payload.length; i += 1) {
      payload[i] ^= mask[i % 4];
    }
  }
  return { opcode, payload, totalBytes: offset + maskOffset + len };
}

describe("proxy.ts", () => {
  test("escapes HTML and rewrites <title> + injects PWA meta, manifest, icons, and SW registration", () => {
    const inputHtml = [
      "<!doctype html>",
      "<html>",
      "  <head>",
      "    <meta charset=\"UTF-8\" />",
      "    <title>Orca Web</title>",
      "    <script type=\"module\" src=\"./assets/web.js\"></script>",
      "  </head>",
      "  <body><div id=\"root\"></div></body>",
      "</html>"
    ].join("\n");

    const out = rewriteHtmlForPwa(inputHtml, {
      appName: 'Host <"Orca"> & $1',
      themeColor: "#0B1120",
      iconSource: "bundled",
      iconVersion: "abc123"
    });

    assert.equal(escapeHtml(`a<b>&"c"'d'`), "a&lt;b&gt;&amp;&quot;c&quot;&#39;d&#39;");
    assert.ok(out.includes("<title>Host &lt;&quot;Orca&quot;&gt; &amp; $1</title>"));
    assert.ok(
      out.includes('<meta name="application-name" content="Host &lt;&quot;Orca&quot;&gt; &amp; $1" />')
    );
    assert.ok(out.includes('<meta name="apple-mobile-web-app-capable" content="yes" />'));
    assert.ok(out.includes('<meta name="theme-color" content="#0B1120" />'));
    assert.ok(out.includes('<link rel="manifest" href="./manifest.webmanifest?v=abc123" />'));
    assert.ok(out.includes('<link rel="icon" type="image/svg+xml" href="./pwa-icons/icon.svg?v=abc123" />'));
    assert.ok(
      out.includes(
        '<link rel="apple-touch-icon" sizes="180x180" href="./pwa-icons/apple-touch-icon.png?v=abc123" />'
      )
    );
    assert.ok(out.includes("navigator.serviceWorker.register('./sw.js', { scope: './' })"));
    assert.equal(out.includes("<title>Orca Web</title>"), false);

    // Local Orca / custom icon mode must NOT mix in the globe icon.svg and must preserve data-rel & script strings
    const htmlWithUpstreamLinks = [
      "<!doctype html>",
      "<html>",
      "  <head>",
      "    <title>Orca Web</title>",
      '    <link rel="stylesheet" data-rel="icon" href="/app.css" />',
      '    <link rel = "manifest" href="/upstream.webmanifest" />',
      '    <link rel="icon" title="A > B" href="/upstream.ico" />',
      '    <script>const tmpl = \'<link rel="icon" href="/preview.ico">\';</script>',
      "  </head>",
      "  <body></body>",
      "</html>"
    ].join("\n");
    const localOut = rewriteHtmlForPwa(htmlWithUpstreamLinks, {
      appName: "Orca",
      themeColor: "#0B1120",
      iconSource: "local_orca",
      iconVersion: "orca999"
    });
    assert.equal(localOut.includes("icon.svg"), false);
    assert.equal(localOut.includes("/upstream.webmanifest"), false);
    assert.equal(localOut.includes("/upstream.ico"), false);
    assert.equal(localOut.includes('B" href='), false);
    assert.ok(localOut.includes('const tmpl = \'<link rel="icon" href="/preview.ico">\';'));
    assert.ok(localOut.includes('<link rel="stylesheet" data-rel="icon" href="/app.css" />'));
    assert.ok(
      localOut.includes('<link rel="icon" type="image/png" sizes="192x192" href="./pwa-icons/icon-192.png?v=orca999" />')
    );
    assert.ok(
      localOut.includes('<link rel="icon" type="image/png" sizes="512x512" href="./pwa-icons/icon-512.png?v=orca999" />')
    );
  });

  test("builds manifest.webmanifest and pass-through sw.js", () => {
    const manifest = JSON.parse(
      buildManifestJson({
        appName: "itako-orca-server",
        shortName: "itako-orca",
        themeColor: "#112233",
        backgroundColor: "#0B1120"
      })
    ) as Record<string, unknown>;
    assert.equal(manifest.id, "/");
    assert.equal(manifest.name, "itako-orca-server");
    assert.equal(manifest.short_name, "itako-orca");
    assert.equal(manifest.start_url, "/web-index.html");
    assert.equal(manifest.scope, "/");
    assert.equal(manifest.display, "standalone");
    assert.equal(manifest.theme_color, "#112233");
    assert.equal(manifest.background_color, "#0B1120");
    assert.equal((manifest.icons as unknown[]).length, 3);

    const sw = buildServiceWorkerJs();
    assert.ok(sw.includes("skipWaiting()"));
    assert.ok(sw.includes("clients.claim()"));
    assert.ok(sw.includes("fetch(event.request)"));
  });

  test("proxies HTTP, injects HTML with accurate Content-Length, updates live, and relays WebSocket Upgrade", async () => {
    const upstreamHeadersSeen: Array<Record<string, string | string[] | undefined>> = [];
    const upstreamUrlsSeen: string[] = [];
    const upstreamSockets = new Set<net.Socket>();

    const upstream = http.createServer((req, res) => {
      upstreamUrlsSeen.push(req.url ?? "");
      upstreamHeadersSeen.push(req.headers);

      if (req.url === "/" || req.url === "/index.html" || req.url === "/web-index.html") {
        if (req.headers["if-none-match"]) {
          res.writeHead(304);
          res.end();
          return;
        }
        const html = "<!doctype html><html><head><title>Orca Web</title></head><body>ok</body></html>";
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "ETag": '"upstream-v1"',
          "Content-Length": String(Buffer.byteLength(html, "utf8"))
        });
        res.end(html);
        return;
      }
      if (req.url?.startsWith("/assets/app.js")) {
        const js = "console.log('hello');";
        res.writeHead(200, {
          "Content-Type": "application/javascript; charset=utf-8",
          "Content-Length": String(Buffer.byteLength(js, "utf8"))
        });
        res.end(js);
        return;
      }
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found");
    });

    // Real RFC 6455 WebSocket echo handler on upstream
    upstream.on("upgrade", (req, socket) => {
      upstreamSockets.add(socket);
      socket.once("close", () => upstreamSockets.delete(socket));
      upstreamUrlsSeen.push(`WS:${req.url ?? ""}`);
      const key = String(req.headers["sec-websocket-key"] ?? "");
      const accept = createHash("sha1")
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        [
          "HTTP/1.1 101 Switching Protocols",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Accept: ${accept}`,
          "",
          ""
        ].join("\r\n")
      );
      let pending = Buffer.alloc(0);
      socket.on("data", (chunk: Buffer) => {
        pending = Buffer.concat([pending, chunk]);
        while (true) {
          const frame = decodeWsFrame(pending);
          if (!frame) break;
          pending = pending.subarray(frame.totalBytes);
          if (frame.opcode === 0x8) {
            socket.end(encodeWsFrame(0x8, Buffer.alloc(0), false));
            return;
          }
          // Echo back text/binary frames unmasked (server->client)
          socket.write(encodeWsFrame(frame.opcode, frame.payload, false));
        }
      });
    });

    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as net.AddressInfo).port;

    const proxy = new PwaReverseProxy({
      proxyPort: 0,
      upstreamPort,
      appName: "itako-orca-server",
      shortName: "itako-orca-server",
      themeColor: "#0B1120",
      backgroundColor: "#0B1120",
      customIconPath: null
    });

    try {
      await proxy.start();
      const proxyPort = proxy.getBoundPort()!;
      assert.ok(proxyPort > 0);

      // 1. HTML injection on /web-index.html (strips conditional cache headers so rewritten title isn't masked by 304)
      const htmlRes = await httpGet(proxyPort, "/web-index.html", {
        "Accept-Encoding": "gzip, deflate, br",
        "If-None-Match": '"upstream-v1"'
      });
      assert.equal(htmlRes.status, 200);
      assert.equal(htmlRes.headers.etag, undefined);
      const htmlText = htmlRes.body.toString("utf8");
      assert.equal(
        Number(htmlRes.headers["content-length"]),
        Buffer.byteLength(htmlText, "utf8")
      );
      assert.ok(htmlText.includes("<title>itako-orca-server</title>"));
      assert.ok(htmlText.includes('./manifest.webmanifest'));
      assert.equal(upstreamHeadersSeen[0]["accept-encoding"], "identity");

      // 2. Non-HTML asset pass-through
      const assetRes = await httpGet(proxyPort, "/assets/app.js?v=1");
      assert.equal(assetRes.status, 200);
      assert.equal(assetRes.body.toString("utf8"), "console.log('hello');");

      // 3. Manifest, SW, and Icons
      const manifestRes = await httpGet(proxyPort, "/manifest.webmanifest");
      assert.equal(manifestRes.status, 200);
      assert.ok(String(manifestRes.headers["content-type"]).includes("application/manifest+json"));
      const manifestObj = JSON.parse(manifestRes.body.toString("utf8")) as Record<string, unknown>;
      assert.equal(manifestObj.name, "itako-orca-server");

      const swRes = await httpGet(proxyPort, "/sw.js");
      assert.equal(swRes.status, 200);
      assert.equal(swRes.headers["service-worker-allowed"], "/");

      const icon192 = await httpGet(proxyPort, "/pwa-icons/icon-192.png");
      assert.equal(icon192.status, 200);
      assert.equal(icon192.body[0], 0x89);
      assert.equal(icon192.body[1], 0x50);

      const favRes = await httpGet(proxyPort, "/favicon.ico");
      assert.equal(favRes.status, 200);
      assert.equal(favRes.headers["content-type"], "image/x-icon");
      assertValidFaviconIco(favRes.body);

      // 4. Dynamic config update without restart
      await proxy.updateConfig({
        proxyPort: 0,
        upstreamPort,
        appName: "Custom Orca Studio",
        shortName: "Orca Studio",
        themeColor: "#1E293B",
        backgroundColor: "#0F172A",
        customIconPath: path.resolve("assets", "icon.png")
      });
      assert.equal(proxy.getBoundPort(), proxyPort);

      const updatedManifestRes = await httpGet(proxyPort, "/manifest.webmanifest");
      const updatedManifest = JSON.parse(updatedManifestRes.body.toString("utf8")) as Record<string, unknown>;
      assert.equal(updatedManifest.name, "Custom Orca Studio");
      assert.equal(updatedManifest.short_name, "Orca Studio");
      assert.equal(updatedManifest.theme_color, "#1E293B");

      const updatedHtmlRes = await httpGet(proxyPort, "/");
      assert.ok(updatedHtmlRes.body.toString("utf8").includes("<title>Custom Orca Studio</title>"));

      // 5. Real WebSocket Upgrade bidirectional relay (text + binary + query string)
      await new Promise<void>((resolve, reject) => {
        const client = net.connect({ host: "127.0.0.1", port: proxyPort });
        const timer = setTimeout(() => {
          client.destroy();
          reject(new Error("WebSocket relay test timed out"));
        }, 5000);
        const wsKey = "dGhlIHNhbXBsZSBub25jZQ==";
        let stage: "handshake" | "frames" = "handshake";
        let buf = Buffer.alloc(0);
        const received: Array<{ opcode: number; text: string }> = [];

        client.on("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
        client.once("connect", () => {
          client.write(
            [
              "GET /?orca-client=web HTTP/1.1",
              `Host: 127.0.0.1:${proxyPort}`,
              "Upgrade: websocket",
              "Connection: Upgrade",
              `Sec-WebSocket-Key: ${wsKey}`,
              "Sec-WebSocket-Version: 13",
              "",
              ""
            ].join("\r\n")
          );
        });

        client.on("data", (chunk: Buffer) => {
          buf = Buffer.concat([buf, chunk]);
          if (stage === "handshake") {
            const sep = buf.indexOf("\r\n\r\n");
            if (sep < 0) return;
            const headText = buf.subarray(0, sep).toString("utf8");
            assert.ok(headText.includes("HTTP/1.1 101 Switching Protocols"));
            buf = buf.subarray(sep + 4);
            stage = "frames";
            // Send masked text frame + masked binary frame
            client.write(encodeWsFrame(0x1, Buffer.from("hello-ws", "utf8"), true));
            client.write(encodeWsFrame(0x2, Buffer.from([1, 2, 3, 4]), true));
          }
          if (stage === "frames") {
            while (true) {
              const frame = decodeWsFrame(buf);
              if (!frame) break;
              buf = buf.subarray(frame.totalBytes);
              if (frame.opcode === 0x1 || frame.opcode === 0x2) {
                received.push({
                  opcode: frame.opcode,
                  text:
                    frame.opcode === 0x1
                      ? frame.payload.toString("utf8")
                      : Array.from(frame.payload).join(",")
                });
                if (received.length === 2) {
                  assert.deepEqual(received, [
                    { opcode: 1, text: "hello-ws" },
                    { opcode: 2, text: "1,2,3,4" }
                  ]);
                  clearTimeout(timer);
                  client.destroy();
                  resolve();
                  return;
                }
              }
            }
          }
        });
      });

      assert.ok(upstreamUrlsSeen.includes("WS:/?orca-client=web"));

      // 6. Rollback to previous working port if rebind to occupied port fails
      const blocker = net.createServer();
      await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
      const busyPort = (blocker.address() as net.AddressInfo).port;
      try {
        await assert.rejects(() =>
          proxy.updateConfig({
            ...proxy.getConfig(),
            proxyPort: busyPort
          })
        );
        assert.equal(proxy.isRunning(), true);
        assert.equal(proxy.getBoundPort(), proxyPort);
        const stillAlive = await httpGet(proxyPort, "/manifest.webmanifest");
        assert.equal(stillAlive.status, 200);
      } finally {
        await new Promise<void>((resolve) => blocker.close(() => resolve()));
      }
    } finally {
      await proxy.stop();
      for (const sock of upstreamSockets) {
        sock.destroy();
      }
      upstreamSockets.clear();
      await new Promise<void>((resolve) => {
        upstream.close(() => resolve());
        upstream.closeAllConnections?.();
      });
    }
  });

  test("bundled fallback PNG assets have exact dimensions and centered artwork across all 4 quadrants", () => {
    const expectations: Array<{ file: string; size: number; opaqueCorners: boolean }> = [
      { file: "icon.png", size: 256, opaqueCorners: false },
      { file: "pwa-icon-192.png", size: 192, opaqueCorners: false },
      { file: "pwa-icon-512.png", size: 512, opaqueCorners: false },
      { file: "pwa-icon-maskable-512.png", size: 512, opaqueCorners: true },
      { file: "apple-touch-icon.png", size: 180, opaqueCorners: true }
    ];

    for (const item of expectations) {
      const buf = fs.readFileSync(path.resolve("assets", item.file));
      const decoded = decodePngRgba(buf);
      assert.equal(decoded.width, item.size, `${item.file} width`);
      assert.equal(decoded.height, item.size, `${item.file} height`);

      const { width, height, rgba } = decoded;
      const corners = [
        0,
        (width - 1) * 4,
        (height - 1) * width * 4,
        ((height - 1) * width + (width - 1)) * 4
      ];
      if (item.opaqueCorners) {
        for (const c of corners) {
          assert.equal(rgba[c + 3], 255, `${item.file} corner must be opaque`);
        }
      }

      // Both dark navy background AND bright cyan/white globe foreground pixels must span all 4 quadrants
      const bgCounts = [0, 0, 0, 0];
      const quadCounts = [0, 0, 0, 0];
      const midX = width / 2;
      const midY = height / 2;
      for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
          const i = (y * width + x) * 4;
          const r = rgba[i];
          const g = rgba[i + 1];
          const b = rgba[i + 2];
          const isDarkNavyBg = r < 50 && g < 60 && b < 85 && rgba[i + 3] > 200;
          const isCyanStroke = b > 120 && b - r > 40;
          const isWhiteArrow = r > 210 && g > 210 && b > 210;
          const q = (y < midY ? 0 : 2) + (x < midX ? 0 : 1);
          if (rgba[i + 3] > 200 && (isCyanStroke || isWhiteArrow)) {
            quadCounts[q] += 1;
          } else if (isDarkNavyBg) {
            bgCounts[q] += 1;
          }
        }
      }
      for (let q = 0; q < 4; q += 1) {
        assert.ok(bgCounts[q] > 100, `${item.file} quadrant ${q} has dark background (${bgCounts[q]})`);
        assert.ok(quadCounts[q] > 20, `${item.file} quadrant ${q} has bright foreground (${quadCounts[q]})`);
      }
    }
  });

  test("serves resized exact-dimension PNGs, opaque centered maskable icon, and cache-busted URLs for local Orca icon", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `web-pwa-local-icon-${process.pid}-`));
    let upstream: http.Server | null = null;
    let proxy: PwaReverseProxy | null = null;

    try {
      const srcSize = 512;
      const srcRgba = new Uint8Array(srcSize * srcSize * 4);
      // Synthetic squircle icon with transparent outer margin, dark interior (#303030->#080808), and centered white mark
      for (let y = 0; y < srcSize; y += 1) {
        for (let x = 0; x < srcSize; x += 1) {
          const idx = (y * srcSize + x) * 4;
          const inSquircle = x >= 48 && x < 464 && y >= 48 && y < 464;
          if (!inSquircle) {
            srcRgba[idx + 3] = 0;
            continue;
          }
          const inMark = x >= 156 && x < 356 && y >= 156 && y < 356;
          if (inMark) {
            srcRgba[idx] = 245;
            srcRgba[idx + 1] = 245;
            srcRgba[idx + 2] = 245;
            srcRgba[idx + 3] = 255;
          } else {
            const v = Math.round(48 * (1 - y / srcSize) + 8 * (y / srcSize));
            srcRgba[idx] = v;
            srcRgba[idx + 1] = v;
            srcRgba[idx + 2] = v;
            srcRgba[idx + 3] = 255;
          }
        }
      }
      const localOrcaPngPath = path.join(tmpDir, "orca-ide.png");
      fs.writeFileSync(localOrcaPngPath, encodePngRgba(srcSize, srcSize, srcRgba));

      // Edge-to-edge full-square custom icon (foreground reaches corners) to verify circular safe-zone scaling
      const edgeRgba = new Uint8Array(128 * 128 * 4);
      for (let y = 0; y < 128; y += 1) {
        for (let x = 0; x < 128; x += 1) {
          const idx = (y * 128 + x) * 4;
          const isCornerBg = (x < 4 || x >= 124) && (y < 4 || y >= 124);
          edgeRgba[idx] = isCornerBg ? 16 : 240;
          edgeRgba[idx + 1] = isCornerBg ? 24 : 240;
          edgeRgba[idx + 2] = isCornerBg ? 40 : 240;
          edgeRgba[idx + 3] = 255;
        }
      }
      const edgeCustomPath = path.join(tmpDir, "edge-custom.png");
      fs.writeFileSync(edgeCustomPath, encodePngRgba(128, 128, edgeRgba));

      upstream = http.createServer((_req, res) => {
        const html = "<!doctype html><html><head><title>Orca Web</title></head><body>ok</body></html>";
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Length": String(Buffer.byteLength(html, "utf8"))
        });
        res.end(html);
      });
      await new Promise<void>((resolve) => upstream!.listen(0, "127.0.0.1", resolve));
      const upstreamPort = (upstream.address() as net.AddressInfo).port;

      proxy = new PwaReverseProxy({
        proxyPort: 0,
        upstreamPort,
        appName: "orca-box",
        shortName: "orca-box",
        themeColor: "#0B1120",
        backgroundColor: "#0B1120",
        customIconPath: null,
        localOrcaIconPath: localOrcaPngPath,
        iconSource: "local_orca"
      });

      await proxy.start();
      const port = proxy.getBoundPort()!;

      const htmlRes = await httpGet(port, "/web-index.html");
      const htmlText = htmlRes.body.toString("utf8");
      assert.equal(htmlRes.status, 200);
      assert.equal(htmlText.includes("icon.svg"), false);
      assert.match(htmlText, /href="\.\/manifest\.webmanifest\?v=[a-f0-9]+"/);
      assert.match(htmlText, /href="\.\/pwa-icons\/icon-192\.png\?v=[a-f0-9]+"/);
      assert.match(htmlText, /href="\.\/pwa-icons\/icon-512\.png\?v=[a-f0-9]+"/);

      const svgRes = await httpGet(port, "/pwa-icons/icon.svg");
      assert.equal(svgRes.status, 404);

      const manifestRes = await httpGet(port, "/manifest.webmanifest");
      const manifest = JSON.parse(manifestRes.body.toString("utf8")) as {
        icons: Array<{ src: string; sizes: string; purpose: string }>;
      };
      assert.equal(manifest.icons.length, 3);
      for (const entry of manifest.icons) {
        assert.match(entry.src, /\?v=[a-f0-9]+$/);
        const iconRes = await httpGet(port, entry.src);
        assert.equal(iconRes.status, 200);
        const dims = readPngDimensions(iconRes.body);
        assert.ok(dims);
        assert.equal(`${dims.width}x${dims.height}`, entry.sizes);
      }

      const maskRes = await httpGet(port, "/pwa-icons/icon-maskable-512.png");
      const maskDecoded = decodePngRgba(maskRes.body);
      assert.equal(maskDecoded.width, 512);
      assert.equal(maskDecoded.height, 512);
      for (const idx of [0, 511 * 4, 511 * 512 * 4, (511 * 512 + 511) * 4]) {
        assert.equal(maskDecoded.rgba[idx + 3], 255);
      }
      // White mark must lie strictly inside the 80% safe-zone circle (radius <= 204.8 px)
      const qCounts = [0, 0, 0, 0];
      for (let y = 0; y < 512; y += 1) {
        for (let x = 0; x < 512; x += 1) {
          const i = (y * 512 + x) * 4;
          if (maskDecoded.rgba[i] > 200) {
            const dist = Math.hypot(x - 255.5, y - 255.5);
            assert.ok(dist <= 204.8, `Mark inside safe-zone circle (dist=${dist.toFixed(1)})`);
            qCounts[(y < 256 ? 0 : 2) + (x < 256 ? 0 : 1)] += 1;
          }
        }
      }
      assert.ok(qCounts.every((c) => c > 500), `All quadrants populated: ${qCounts.join(",")}`);

      const touchRes = await httpGet(port, "/pwa-icons/apple-touch-icon.png");
      assert.deepEqual(readPngDimensions(touchRes.body), { width: 180, height: 180 });

      const localFavRes = await httpGet(port, "/favicon.ico");
      assert.equal(localFavRes.status, 200);
      assert.equal(localFavRes.headers["content-type"], "image/x-icon");
      assertValidFaviconIco(localFavRes.body);

      // Switching to edge-to-edge custom icon still keeps foreground inside safe circle AND preserves prior versioned URL bytes
      const oldIcon192Url = manifest.icons[0].src;
      const oldVersionMatch = /\?v=([a-f0-9]+)$/.exec(oldIcon192Url);
      assert.ok(oldVersionMatch);
      const oldVersion = oldVersionMatch[1];
      const oldBytesBeforeSwitch = (await httpGet(port, oldIcon192Url)).body;
      const oldFavBeforeSwitch = (await httpGet(port, `/favicon.ico?v=${oldVersion}`)).body;
      assert.equal(oldFavBeforeSwitch.equals(localFavRes.body), true);

      await proxy.updateConfig({
        ...proxy.getConfig(),
        customIconPath: edgeCustomPath,
        iconSource: "custom"
      });
      const oldFetch = await httpGet(port, oldIcon192Url);
      assert.equal(oldFetch.status, 200);
      assert.equal(oldFetch.body.equals(oldBytesBeforeSwitch), true);

      const pinnedFavFetch = await httpGet(port, `/favicon.ico?v=${oldVersion}`);
      assert.equal(pinnedFavFetch.status, 200);
      assert.equal(pinnedFavFetch.headers["content-type"], "image/x-icon");
      assert.equal(pinnedFavFetch.body.equals(oldFavBeforeSwitch), true);

      const newManifest = JSON.parse(
        (await httpGet(port, "/manifest.webmanifest")).body.toString("utf8")
      ) as { icons: Array<{ src: string }> };
      const newBytes = (await httpGet(port, newManifest.icons[0].src)).body;
      assert.equal(newBytes.equals(oldBytesBeforeSwitch), false);

      const customFavRes = await httpGet(port, "/favicon.ico");
      assert.equal(customFavRes.status, 200);
      assert.equal(customFavRes.headers["content-type"], "image/x-icon");
      assertValidFaviconIco(customFavRes.body);
      assert.equal(customFavRes.body.equals(localFavRes.body), false);

      const staleFavRes = await httpGet(port, "/favicon.ico?v=stale000");
      assert.equal(staleFavRes.status, 302);
      assert.match(String(staleFavRes.headers.location), /^\/favicon\.ico\?v=[a-f0-9]+$/);

      const customMaskRes = await httpGet(port, "/pwa-icons/icon-maskable-512.png");
      const customMask = decodePngRgba(customMaskRes.body);
      let customFgCount = 0;
      for (let y = 0; y < 512; y += 1) {
        for (let x = 0; x < 512; x += 1) {
          const i = (y * 512 + x) * 4;
          if (customMask.rgba[i] > 180) {
            customFgCount += 1;
            const dist = Math.hypot(x - 255.5, y - 255.5);
            assert.ok(dist <= 204.8, `Edge custom mark stays in circle (dist=${dist.toFixed(1)})`);
          }
        }
      }
      assert.ok(customFgCount > 1000, `Expected foreground pixels in custom maskable icon, got ${customFgCount}`);
    } finally {
      if (proxy) {
        await proxy.stop();
      }
      if (upstream) {
        await new Promise<void>((resolve) => upstream!.close(() => resolve()));
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

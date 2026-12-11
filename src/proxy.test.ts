import { assert, describe, test } from "orca/testing";
import { createHash } from "node:crypto";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import {
  buildManifestJson,
  buildServiceWorkerJs,
  escapeHtml,
  PwaReverseProxy,
  rewriteHtmlForPwa
} from "./proxy.ts";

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
      themeColor: "#0B1120"
    });

    assert.equal(escapeHtml(`a<b>&"c"'d'`), "a&lt;b&gt;&amp;&quot;c&quot;&#39;d&#39;");
    assert.ok(out.includes("<title>Host &lt;&quot;Orca&quot;&gt; &amp; $1</title>"));
    assert.ok(
      out.includes('<meta name="application-name" content="Host &lt;&quot;Orca&quot;&gt; &amp; $1" />')
    );
    assert.ok(out.includes('<meta name="apple-mobile-web-app-capable" content="yes" />'));
    assert.ok(out.includes('<meta name="theme-color" content="#0B1120" />'));
    assert.ok(out.includes('<link rel="manifest" href="./manifest.webmanifest" />'));
    assert.ok(out.includes('<link rel="apple-touch-icon" sizes="180x180" href="./pwa-icons/apple-touch-icon.png" />'));
    assert.ok(out.includes("navigator.serviceWorker.register('./sw.js', { scope: './' })"));
    assert.equal(out.includes("<title>Orca Web</title>"), false);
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
      assert.ok(favRes.body.length > 0);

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
});

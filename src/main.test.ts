import { assert, describe, mockHost, mountWorker, test } from "orca/testing";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { CommandContext, OrcaWorkerApi, PanelRequestContext } from "orca/worker";
import * as main from "./main.ts";
import { WebPwaWorkerController } from "./main.ts";
import { encodePngRgba } from "./png.ts";
import type { PluginStatusSnapshot } from "./protocol.ts";
import type { CliRunner } from "./tailscale.ts";

function makeFakeHostApi(
  initialSettings: Record<string, unknown>,
  logs: string[],
  storage: Record<string, unknown> = {}
) {
  const settings = { ...initialSettings };
  const handlers = new Map<string, (input: unknown, ctx: PanelRequestContext) => unknown>();
  const commands = new Map<string, (args: unknown, ctx: CommandContext) => unknown>();
  const settingsListeners: Array<(change: { key: string }) => void> = [];
  const statusBarUpdates: Array<Record<string, unknown>> = [];
  const notifications: Array<Record<string, unknown>> = [];

  const orca: OrcaWorkerApi = {
    api: { major: 1, minor: 10 },
    grantedCapabilities: ["settings:own", "storage:own", "notifications:show"],
    log: (msg: string) => logs.push(msg),
    commands: {
      register: (id, handler) => {
        commands.set(id, handler);
        return { dispose: () => commands.delete(id) };
      }
    },
    events: {
      on: () => ({ dispose: () => {} })
    },
    hooks: {
      on: () => ({ dispose: () => {} })
    },
    panels: {
      handle: ((name: string, handler: (input: unknown, ctx: PanelRequestContext) => unknown) => {
        handlers.set(name, handler);
        return { dispose: () => handlers.delete(name) };
      }) as OrcaWorkerApi["panels"]["handle"],
      post: () => {}
    },
    storage: {
      get: async (key: string) => (storage[key] ?? null) as never,
      set: async (key: string, value: unknown) => {
        storage[key] = value;
      },
      delete: async (key: string) => {
        delete storage[key];
      },
      keys: async () => Object.keys(storage),
      onDidChange: () => ({ dispose: () => {} })
    },
    settings: {
      get: async (key?: string) => (key ? settings[key] : { ...settings }) as never,
      set: async (key: string, value: unknown) => {
        settings[key] = value;
      },
      onDidChange: (listener) => {
        settingsListeners.push(listener);
        return { dispose: () => {} };
      }
    },
    secrets: {
      get: async () => null,
      set: async () => {},
      delete: async () => {}
    },
    host: {
      has: (method: string) => method === "statusBar.update" || method === "notifications.show",
      call: (async (method: string, params?: Record<string, unknown>) => {
        if (method === "settings.get") {
          return { settings: { ...settings } };
        }
        if (method === "settings.set" && params) {
          settings[String(params.key)] = params.value;
          for (const l of settingsListeners) {
            l({ key: String(params.key) });
          }
          return { ok: true };
        }
        if (method === "statusBar.update" && params) {
          statusBarUpdates.push(params);
          return { ok: true };
        }
        if (method === "notifications.show" && params) {
          notifications.push(params);
          return { delivered: true };
        }
        return {};
      }) as OrcaWorkerApi["host"]["call"]
    }
  };

  return {
    orca,
    storage,
    statusBarUpdates,
    notifications,
    setSetting(key: string, value: unknown) {
      settings[key] = value;
      for (const l of settingsListeners) {
        l({ key });
      }
    },
    async request<T = unknown>(name: string, input?: unknown): Promise<T> {
      const handler = handlers.get(name);
      if (!handler) {
        throw new Error(`Missing handler: ${name}`);
      }
      return (await handler(input, {
        panel: { id: "p1", surface: "panel", contributionId: "dashboard" },
        signal: new AbortController().signal
      })) as T;
    },
    async command(id: string): Promise<unknown> {
      const cmd = commands.get(id);
      if (!cmd) {
        throw new Error(`Missing command: ${id}`);
      }
      return await cmd(undefined, { signal: new AbortController().signal });
    }
  };
}

function makeCliRunner(opts: {
  onServeEnable?: (args: readonly string[]) => void;
  onServeDisable?: (args: readonly string[]) => void;
}): CliRunner {
  let currentServeJson = JSON.stringify({
    TCP: { "443": { HTTPS: true } },
    Web: {
      "itako-orca-server.tailbb8253.ts.net:443": {
        Handlers: { "/": { Proxy: "http://127.0.0.1:48731" } }
      }
    }
  });

  return async (_cmd, args) => {
    if (args[0] === "status") {
      return {
        stdout: JSON.stringify({
          BackendState: "Running",
          Self: {
            HostName: "itako-orca-server",
            DNSName: "itako-orca-server.tailbb8253.ts.net."
          }
        }),
        stderr: ""
      };
    }
    if (args[0] === "serve" && args[1] === "status") {
      return { stdout: currentServeJson, stderr: "" };
    }
    if (args[0] === "serve" && args.includes("off")) {
      opts.onServeDisable?.(args);
      currentServeJson = JSON.stringify({
        TCP: { "443": { HTTPS: true } },
        Web: {
          "itako-orca-server.tailbb8253.ts.net:443": {
            Handlers: { "/": { Proxy: "http://127.0.0.1:48731" } }
          }
        }
      });
      return { stdout: "", stderr: "" };
    }
    if (args[0] === "serve") {
      opts.onServeEnable?.(args);
      const httpsArg = args.find((a) => a.startsWith("--https=")) ?? "--https=8443";
      const port = httpsArg.split("=")[1];
      const target = args[args.length - 1];
      currentServeJson = JSON.stringify({
        TCP: { "443": { HTTPS: true }, [port]: { HTTPS: true } },
        Web: {
          "itako-orca-server.tailbb8253.ts.net:443": {
            Handlers: { "/": { Proxy: "http://127.0.0.1:48731" } }
          },
          [`itako-orca-server.tailbb8253.ts.net:${port}`]: {
            Handlers: { "/": { Proxy: target } }
          }
        }
      });
      return { stdout: "", stderr: "" };
    }
    if (args[0] === "pair") {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            available: true,
            pairingUrl: "orca://pair?code=secret-token-xyz",
            endpoint: "wss://itako-orca-server.tailbb8253.ts.net:8443",
            deviceId: "dev-99",
            webClientUrl:
              "https://itako-orca-server.tailbb8253.ts.net:8443/web-index.html#pairing=orca%3A%2F%2Fpair%3Fcode%3Dsecret-token-xyz"
          }
        }),
        stderr: ""
      };
    }
    throw new Error(`Unexpected CLI call: ${args.join(" ")}`);
  };
}

describe("main.ts worker controller", () => {
  test("mounts worker via mountWorker and exposes RPCs & commands cleanly", async () => {
    const host = mockHost({
      settings: {
        httpsPort: 8443,
        proxyPort: 16890,
        upstreamPort: 16891,
        autoManageTailscaleServe: false,
        tailscaleCommand: "/nonexistent/tailscale"
      }
    });

    const worker = await mountWorker(main, { host });
    try {
      const snap = (await worker.request("status")) as PluginStatusSnapshot;
      assert.equal(snap.proxy.running, true);
      assert.equal(snap.proxyPort, 16890);
      assert.equal(snap.httpsPort, 8443);
      const summary = await worker.command("web-pwa.openPanel");
      assert.match(String(summary), /Web PWA/);
      assert.deepEqual(worker.refusals, []);
    } finally {
      await worker.deactivate();
    }
  });

  test("refuses port 443 conflict without overwriting, enables 8443, and keeps pairing secrets out of logs & storage", async () => {
    const serveCalls: string[][] = [];
    const logs: string[] = [];
    const storage: Record<string, unknown> = {};

    const fake = makeFakeHostApi(
      {
        httpsPort: 443,
        proxyPort: 16869,
        upstreamPort: 16868,
        autoManageTailscaleServe: false
      },
      logs,
      storage
    );

    const controller = new WebPwaWorkerController(fake.orca, {
      cliRunner: makeCliRunner({
        onServeEnable: (args) => serveCalls.push([...args])
      }),
      upstreamChecker: async (port) => ({
        reachable: true,
        url: `http://127.0.0.1:${port}/web-index.html`,
        statusCode: 200,
        error: null,
        checkedAtMs: 1_700_000_000_000
      }),
      now: () => 1_700_000_000_000,
      localOrcaIconCandidates: []
    });

    try {
      await controller.start();

      const initial = await fake.request<PluginStatusSnapshot>("status");
      assert.equal(initial.appName, "itako-orca-server");
      assert.equal(initial.appNameSource, "tailscale");
      assert.equal(initial.iconSource, "bundled");
      assert.equal(initial.useLocalOrcaIcon, true);
      assert.equal(initial.tailscale.portState, "conflict");
      assert.equal(initial.proxy.running, true);

      // Trying to enable Serve on 443 refuses and does NOT invoke `tailscale serve`
      const conflictRes = await fake.request<PluginStatusSnapshot>("enableServe");
      assert.equal(serveCalls.length, 0);
      assert.ok(conflictRes.actionError?.includes("443"));
      assert.ok(conflictRes.actionError?.includes("48731"));

      // Switch httpsPort to 8443 and verify proxy manifest & enableServe
      fake.setSetting("httpsPort", 8443);
      await new Promise((r) => setTimeout(r, 30));

      const enabled = await fake.request<PluginStatusSnapshot>("enableServe");
      assert.equal(enabled.tailscale.portState, "serving_this_proxy");
      assert.equal(
        enabled.publicWebUrl,
        "https://itako-orca-server.tailbb8253.ts.net:8443/web-index.html"
      );
      assert.equal(serveCalls.length, 1);
      assert.ok(fake.statusBarUpdates.some((u) => u.tone === "success" && u.text === "PWA :8443"));

      const manifestBody = await new Promise<string>((resolve, reject) => {
        http
          .request(
            {
              hostname: "127.0.0.1",
              port: 16869,
              path: "/manifest.webmanifest",
              headers: { connection: "close" }
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on("data", (c: Buffer) => chunks.push(c));
              res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
            }
          )
          .on("error", reject)
          .end();
      });
      assert.equal(JSON.parse(manifestBody).name, "itako-orca-server");

      // Generate WSS pairing link and verify NO secrets land in logs, storage, or status snapshot
      const pairRes = await fake.request<{ webClientUrl: string }>("generatePairingLink");
      assert.ok(pairRes.webClientUrl.includes("secret-token-xyz"));

      const statusAfterPair = await fake.request<PluginStatusSnapshot>("status");
      assert.equal(JSON.stringify(statusAfterPair).includes("secret-token-xyz"), false);
      assert.equal(JSON.stringify(storage).includes("secret-token-xyz"), false);
      assert.equal(logs.some((line) => line.includes("secret-token-xyz")), false);
    } finally {
      await controller.stop();
    }
  });

  test("autoManageTailscaleServe enables on start and disables only its own port on stop", async () => {
    const enabledArgs: string[][] = [];
    const disabledArgs: string[][] = [];
    const fake = makeFakeHostApi(
      {
        httpsPort: 8443,
        proxyPort: 16879,
        upstreamPort: 16878,
        autoManageTailscaleServe: true
      },
      []
    );

    const controller = new WebPwaWorkerController(fake.orca, {
      cliRunner: makeCliRunner({
        onServeEnable: (args) => enabledArgs.push([...args]),
        onServeDisable: (args) => disabledArgs.push([...args])
      }),
      upstreamChecker: async (port) => ({
        reachable: true,
        url: `http://127.0.0.1:${port}/web-index.html`,
        statusCode: 200,
        error: null,
        checkedAtMs: 1_700_000_000_000
      })
    });

    await controller.start();
    assert.equal(enabledArgs.length, 1);
    assert.ok(enabledArgs[0].includes("--https=8443"));
    assert.ok(enabledArgs[0].includes("http://127.0.0.1:16879"));

    // Changing httpsPort disables old auto-managed 8443 before enabling 9443
    fake.setSetting("httpsPort", 9443);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(disabledArgs.length, 1);
    assert.deepEqual(disabledArgs[0], ["serve", "--https=8443", "off"]);
    assert.equal(enabledArgs.length, 2);
    assert.ok(enabledArgs[1].includes("--https=9443"));

    await controller.stop();
    assert.equal(disabledArgs.length, 2);
    assert.deepEqual(disabledArgs[1], ["serve", "--https=9443", "off"]);
  });

  test("automatically wires local Orca icon to proxy and switches cleanly when useLocalOrcaIcon toggles", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `web-pwa-ctrl-icon-${process.pid}-`));
    const localOrcaPng = path.join(tmpDir, "orca-ide.png");
    const rgba = new Uint8Array(64 * 64 * 4);
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i] = 240;
      rgba[i + 1] = 240;
      rgba[i + 2] = 240;
      rgba[i + 3] = 255;
    }
    fs.writeFileSync(localOrcaPng, encodePngRgba(64, 64, rgba));

    const fake = makeFakeHostApi(
      {
        httpsPort: 8443,
        proxyPort: 16899,
        upstreamPort: 16898,
        autoManageTailscaleServe: false
      },
      []
    );

    const controller = new WebPwaWorkerController(fake.orca, {
      cliRunner: makeCliRunner({}),
      upstreamChecker: async (port) => ({
        reachable: true,
        url: `http://127.0.0.1:${port}/web-index.html`,
        statusCode: 200,
        error: null,
        checkedAtMs: 1_700_000_000_000
      }),
      localOrcaIconCandidates: [localOrcaPng]
    });

    try {
      await controller.start();
      const snapOn = await fake.request<PluginStatusSnapshot>("status");
      assert.equal(snapOn.iconSource, "local_orca");
      assert.equal(snapOn.localOrcaIconPath, localOrcaPng);

      const svgWhileLocal = await new Promise<number>((resolve, reject) => {
        http
          .request(
            { hostname: "127.0.0.1", port: 16899, path: "/pwa-icons/icon.svg", headers: { connection: "close" } },
            (res) => {
              res.resume();
              resolve(res.statusCode ?? 0);
            }
          )
          .on("error", reject)
          .end();
      });
      assert.equal(svgWhileLocal, 404);

      fake.setSetting("useLocalOrcaIcon", false);
      await new Promise((r) => setTimeout(r, 40));

      const snapOff = await fake.request<PluginStatusSnapshot>("status");
      assert.equal(snapOff.iconSource, "bundled");
      assert.equal(snapOff.localOrcaIconPath, null);

      const svgWhileBundled = await new Promise<number>((resolve, reject) => {
        http
          .request(
            { hostname: "127.0.0.1", port: 16899, path: "/pwa-icons/icon.svg", headers: { connection: "close" } },
            (res) => {
              res.resume();
              resolve(res.statusCode ?? 0);
            }
          )
          .on("error", reject)
          .end();
      });
      assert.equal(svgWhileBundled, 200);
    } finally {
      await controller.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

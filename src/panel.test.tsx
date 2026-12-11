import { assert, describe, mockHost, mount, test } from "orca/testing";
import * as panel from "./panel.tsx";
import type { PairingLinkResult, PluginStatusSnapshot } from "./protocol.ts";

function makeSnapshot(overrides: Partial<PluginStatusSnapshot> = {}): PluginStatusSnapshot {
  return {
    language: "en",
    locale: "en",
    appName: "itako-orca-server",
    shortName: "itako-orca-server",
    appNameSource: "tailscale",
    themeColor: "#0B1120",
    backgroundColor: "#0B1120",
    httpsPort: 8443,
    proxyPort: 6769,
    upstreamPort: 6768,
    autoManageTailscaleServe: false,
    useLocalOrcaIcon: true,
    customIconPath: null,
    localOrcaIconPath: "/usr/share/icons/hicolor/512x512/apps/orca-ide.png",
    iconSource: "local_orca",
    activeIconPath: "/usr/share/icons/hicolor/512x512/apps/orca-ide.png",
    publicOrigin: "https://itako-orca-server.tailbb8253.ts.net:8443",
    publicUrl: "https://itako-orca-server.tailbb8253.ts.net:8443/",
    publicWebUrl: "https://itako-orca-server.tailbb8253.ts.net:8443/web-index.html",
    wssAddress: "wss://itako-orca-server.tailbb8253.ts.net:8443",
    orcaCliCommand: "orca",
    tailscaleCommand: "tailscale",
    proxy: {
      running: true,
      bindHost: "127.0.0.1",
      proxyPort: 6769,
      upstreamPort: 6768,
      localUrl: "http://127.0.0.1:6769/web-index.html",
      error: null
    },
    upstream: {
      reachable: true,
      url: "http://127.0.0.1:6768/web-index.html",
      statusCode: 200,
      error: null,
      checkedAtMs: 1_700_000_000_000
    },
    tailscale: {
      available: true,
      cliPath: "tailscale",
      tailscaleRunning: true,
      backendState: "Running",
      hostName: "itako-orca-server",
      dnsName: "itako-orca-server.tailbb8253.ts.net",
      portState: "not_configured",
      httpsPort: 8443,
      expectedTarget: "http://127.0.0.1:6769",
      existingTarget: null,
      conflictMessage: null,
      error: null,
      otherServedPorts: [{ port: 443, target: "http://127.0.0.1:48731" }]
    },
    configError: null,
    actionMessage: null,
    actionError: null,
    updatedAtMs: 1_700_000_000_000,
    ...overrides
  };
}

describe("panel.tsx", () => {
  test("renders status, enables/disables Tailscale Serve, generates & clears pairing link, and opens URL", async () => {
    let state = makeSnapshot();
    const host = mockHost({
      settings: { language: "en" },
      requests: {
        status: () => state,
        refresh: () => state,
        enableServe: () => {
          state = makeSnapshot({
            actionMessage: "Enabled Tailscale Serve on :8443 -> http://127.0.0.1:6769.",
            tailscale: {
              ...state.tailscale,
              portState: "serving_this_proxy",
              existingTarget: "http://127.0.0.1:6769"
            }
          });
          return state;
        },
        disableServe: () => {
          state = makeSnapshot({
            actionMessage: "Disabled Tailscale Serve on :8443 without touching other ports.",
            tailscale: {
              ...state.tailscale,
              portState: "not_configured",
              existingTarget: null
            }
          });
          return state;
        },
        generatePairingLink: (): PairingLinkResult => ({
          webClientUrl:
            "https://itako-orca-server.tailbb8253.ts.net:8443/web-index.html#pairing=orca%3A%2F%2Fpair%3Fcode%3Ddemo",
          pairingUrl: "orca://pair?code=demo",
          endpoint: "wss://itako-orca-server.tailbb8253.ts.net:8443",
          deviceId: "dev-1",
          generatedAtMs: 1_700_000_001_000
        })
      }
    });

    const view = await mount(panel, { host, locale: "en-US" });
    try {
      assert.ok(view.find({ text: "Proxy Only" }));
      const identityKv = view.findAll({ type: "KeyValue" })[0];
      assert.ok(identityKv);
      const identityItems = identityKv.props.items as Array<{ label: string; value: string }>;
      assert.equal(identityItems[0].value, "itako-orca-server (Tailscale device name)");
      assert.equal(identityItems[2].value, "Orca official icon (local)");

      await view.press({ text: "Enable Tailscale Serve" });
      assert.ok(view.find({ text: "HTTPS + PWA Active" }));

      await view.press({ text: "Generate WSS Pairing Link" });
      const codeView = view.find({ label: "Ephemeral PWA Pairing Link" });
      assert.ok(codeView);
      assert.match(String(codeView.props.code), /#pairing=/);
      assert.ok(view.find({ text: "Clear" }));

      await view.press({ text: "Clear" });
      assert.equal(view.find({ label: "Ephemeral PWA Pairing Link" }), null);

      await view.press({ text: "Open Public URL" });
      assert.deepEqual(host.callsOf("shell.openExternal"), [
        { url: "https://itako-orca-server.tailbb8253.ts.net:8443/web-index.html" }
      ]);

      await view.press({ text: "Disable Tailscale Serve" });
      assert.ok(view.find({ text: "Proxy Only" }));

      // Live conflict update
      await view.post(
        "status.changed",
        makeSnapshot({
          httpsPort: 443,
          tailscale: {
            ...state.tailscale,
            httpsPort: 443,
            portState: "conflict",
            existingTarget: "http://127.0.0.1:48731",
            conflictMessage:
              "Port 443 is already served for http://127.0.0.1:48731. Choose a free port such as 8443."
          }
        })
      );
      assert.ok(view.find({ text: "Port Conflict" }));
      assert.ok(view.find({ text: /Choose a free port such as 8443/ }));

      assert.deepEqual(view.errors, []);
      assert.deepEqual(view.warnings, []);
      assert.deepEqual(view.refusals, []);
    } finally {
      await view.unmount();
    }
  });

  test("supports Japanese UI via auto locale and language setting", async () => {
    const state = makeSnapshot({ language: "auto", locale: "ja" });
    const host = mockHost({
      settings: { language: "auto" },
      requests: {
        status: () => state,
        refresh: () => state
      }
    });

    const view = await mount(panel, { host, locale: "ja-JP" });
    try {
      assert.ok(view.find({ text: "ローカルのみ" }));
      assert.ok(view.find({ text: "Tailscale Serve を有効化" }));
      const identityKv = view.findAll({ type: "KeyValue" })[0];
      assert.ok(identityKv);
      const identityItems = identityKv.props.items as Array<{ label: string; value: string }>;
      assert.equal(identityItems[2].value, "Orca 公式アイコン（ローカル自動検出）");
      assert.deepEqual(view.errors, []);
      assert.deepEqual(view.warnings, []);
      assert.deepEqual(view.refusals, []);
    } finally {
      await view.unmount();
    }
  });
});

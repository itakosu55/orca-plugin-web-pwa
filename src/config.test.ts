import { assert, describe, test } from "orca/testing";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildPublicUrls,
  resolveAppIdentity,
  resolveConfigFromSettings
} from "./config.ts";

describe("config.ts", () => {
  test("resolves defaults cleanly", () => {
    const cfg = resolveConfigFromSettings({}, { homeDir: "/tmp/test-home" });
    assert.equal(cfg.configuredAppName, "");
    assert.equal(cfg.configuredShortName, "");
    assert.equal(cfg.themeColor, "#0B1120");
    assert.equal(cfg.backgroundColor, "#0B1120");
    assert.equal(cfg.httpsPort, 443);
    assert.equal(cfg.proxyPort, 6769);
    assert.equal(cfg.upstreamPort, 6768);
    assert.equal(cfg.autoManageTailscaleServe, false);
    assert.equal(cfg.customIconPath, null);
    assert.equal(cfg.language, "auto");
    assert.equal(cfg.configError, null);
  });

  test("resolves device name priority: custom > tailscale HostName > os.hostname", () => {
    const custom = resolveAppIdentity({
      configuredAppName: "  Studio Orca ",
      configuredShortName: "",
      tailscaleHostName: "itako-orca-server",
      osHostname: "local-host"
    });
    assert.deepEqual(custom, {
      appName: "Studio Orca",
      shortName: "Studio Orca",
      appNameSource: "custom"
    });

    const ts = resolveAppIdentity({
      configuredAppName: "",
      configuredShortName: "Orca",
      tailscaleHostName: "itako-orca-server",
      osHostname: "local-host"
    });
    assert.deepEqual(ts, {
      appName: "itako-orca-server",
      shortName: "Orca",
      appNameSource: "tailscale"
    });

    const host = resolveAppIdentity({
      configuredAppName: "",
      configuredShortName: "",
      tailscaleHostName: null,
      osHostname: "my-linux-box"
    });
    assert.deepEqual(host, {
      appName: "my-linux-box",
      shortName: "my-linux-box",
      appNameSource: "hostname"
    });
  });

  test("validates ports, hex colors, and proxy/upstream port collision", () => {
    const cfg = resolveConfigFromSettings({
      themeColor: "not-a-color",
      backgroundColor: "#112233",
      httpsPort: 70000,
      proxyPort: 6768,
      upstreamPort: 6768
    });
    assert.equal(cfg.themeColor, "#0B1120");
    assert.equal(cfg.backgroundColor, "#112233");
    assert.equal(cfg.httpsPort, 443);
    assert.equal(cfg.proxyPort, 6769);
    assert.equal(cfg.upstreamPort, 6768);
    assert.ok(cfg.configError?.includes("themeColor"));
    assert.ok(cfg.configError?.includes("httpsPort"));
    assert.ok(cfg.configError?.includes("proxyPort (6768) cannot match upstreamPort (6768)"));
  });

  test("validates customIconPath PNG signature", () => {
    const tmpDir = path.join(os.tmpdir(), `web-pwa-icon-test-${process.pid}-${Date.now()}`);
    // Use existing asset PNG and a fake non-PNG file in workspace/assets or tmp
    const assetsIcon = path.resolve("assets", "pwa-icon-192.png");
    const validCfg = resolveConfigFromSettings({ customIconPath: assetsIcon });
    assert.equal(validCfg.customIconPath, assetsIcon);
    assert.equal(validCfg.configError, null);

    const invalidCfg = resolveConfigFromSettings({
      customIconPath: path.resolve("assets", "logo.svg")
    });
    assert.equal(invalidCfg.customIconPath, null);
    assert.ok(invalidCfg.configError?.includes("valid PNG header"));

    const missingCfg = resolveConfigFromSettings({
      customIconPath: path.join(tmpDir, "missing.png")
    });
    assert.equal(missingCfg.customIconPath, null);
    assert.ok(missingCfg.configError?.includes("customIconPath"));
    assert.equal(fs.existsSync(tmpDir), false);
  });

  test("builds public URLs with port 443 omitted and non-443 ports included", () => {
    assert.deepEqual(buildPublicUrls("itako-orca-server.tailbb8253.ts.net.", 443), {
      publicOrigin: "https://itako-orca-server.tailbb8253.ts.net",
      publicUrl: "https://itako-orca-server.tailbb8253.ts.net/",
      publicWebUrl: "https://itako-orca-server.tailbb8253.ts.net/web-index.html",
      wssAddress: "wss://itako-orca-server.tailbb8253.ts.net"
    });

    assert.deepEqual(buildPublicUrls("itako-orca-server.tailbb8253.ts.net", 8443), {
      publicOrigin: "https://itako-orca-server.tailbb8253.ts.net:8443",
      publicUrl: "https://itako-orca-server.tailbb8253.ts.net:8443/",
      publicWebUrl: "https://itako-orca-server.tailbb8253.ts.net:8443/web-index.html",
      wssAddress: "wss://itako-orca-server.tailbb8253.ts.net:8443"
    });

    assert.deepEqual(buildPublicUrls(null, 8443), {
      publicOrigin: null,
      publicUrl: null,
      publicWebUrl: null,
      wssAddress: null
    });
  });
});

import { assert, describe, test } from "orca/testing";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildPublicUrls,
  detectLocalOrcaIcon,
  getLocalOrcaIconCandidates,
  resolveAppIdentity,
  resolveConfigFromSettings,
  resolveDefaultOrcaCliCommand,
  resolveDefaultTailscaleCommand
} from "./config.ts";
import { encodePngRgba } from "./png.ts";

describe("config.ts", () => {
  test("resolves defaults cleanly", () => {
    const cfg = resolveConfigFromSettings({}, {
      homeDir: "/tmp/test-home",
      localOrcaIconCandidates: []
    });
    assert.equal(cfg.configuredAppName, "");
    assert.equal(cfg.configuredShortName, "");
    assert.equal(cfg.themeColor, "#0B1120");
    assert.equal(cfg.backgroundColor, "#0B1120");
    assert.equal(cfg.httpsPort, 443);
    assert.equal(cfg.proxyPort, 6769);
    assert.equal(cfg.upstreamPort, 6768);
    assert.equal(cfg.autoManageTailscaleServe, false);
    assert.equal(cfg.useLocalOrcaIcon, true);
    assert.equal(cfg.customIconPath, null);
    assert.equal(cfg.localOrcaIconPath, null);
    assert.equal(cfg.iconSource, "bundled");
    assert.equal(cfg.activeIconPath, null);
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
    }, { localOrcaIconCandidates: [] });
    assert.equal(missingCfg.customIconPath, null);
    assert.equal(missingCfg.iconSource, "bundled");
    assert.ok(missingCfg.configError?.includes("customIconPath"));
    assert.equal(fs.existsSync(tmpDir), false);
  });

  test("resolves icon priority: customIconPath > useLocalOrcaIcon > bundled fallback", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `web-pwa-icon-prio-${process.pid}-`));
    try {
      const local128 = path.join(tmpDir, "128.png");
      const local512 = path.join(tmpDir, "512.png");
      const invalidPng = path.join(tmpDir, "bad.png");
      const customPng = path.join(tmpDir, "custom.png");

      const samplePng = encodePngRgba(4, 4, new Uint8Array(4 * 4 * 4).fill(255));
      fs.writeFileSync(local128, samplePng);
      fs.writeFileSync(local512, samplePng);
      fs.writeFileSync(customPng, samplePng);
      fs.writeFileSync(invalidPng, "not-a-png");

      const detected = detectLocalOrcaIcon({
        candidatePaths: [invalidPng, path.join(tmpDir, "nope.png"), local512, local128]
      });
      assert.equal(detected, local512);

      // 1. Local Orca icon auto-detected by default
      const localCfg = resolveConfigFromSettings(
        {},
        { localOrcaIconCandidates: [local512] }
      );
      assert.equal(localCfg.useLocalOrcaIcon, true);
      assert.equal(localCfg.localOrcaIconPath, local512);
      assert.equal(localCfg.iconSource, "local_orca");
      assert.equal(localCfg.activeIconPath, local512);

      // 2. customIconPath takes precedence over local Orca icon
      const customCfg = resolveConfigFromSettings(
        { customIconPath: customPng, useLocalOrcaIcon: true },
        { localOrcaIconCandidates: [local512] }
      );
      assert.equal(customCfg.iconSource, "custom");
      assert.equal(customCfg.activeIconPath, customPng);

      // 3. Disabling useLocalOrcaIcon falls back to bundled icons
      const disabledCfg = resolveConfigFromSettings(
        { useLocalOrcaIcon: false },
        { localOrcaIconCandidates: [local512] }
      );
      assert.equal(disabledCfg.useLocalOrcaIcon, false);
      assert.equal(disabledCfg.localOrcaIconPath, null);
      assert.equal(disabledCfg.iconSource, "bundled");
      assert.equal(disabledCfg.activeIconPath, null);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("generates XDG and platform candidate paths for local Orca icon detection", () => {
    const linuxCandidates = getLocalOrcaIconCandidates({
      platform: "linux",
      homeDir: "/home/alice",
      env: { XDG_DATA_HOME: "/home/alice/.data", XDG_DATA_DIRS: "/opt/share:/usr/share" }
    });
    assert.ok(linuxCandidates.includes("/home/alice/.data/icons/hicolor/512x512/apps/orca-ide.png"));
    assert.ok(linuxCandidates.includes("/opt/share/icons/hicolor/512x512/apps/orca-ide.png"));
    assert.ok(linuxCandidates.includes("/usr/share/icons/hicolor/512x512/apps/orca-ide.png"));
    assert.ok(linuxCandidates.includes("/usr/share/pixmaps/orca-ide.png"));
    assert.ok(
      linuxCandidates.indexOf("/usr/share/icons/hicolor/512x512/apps/orca-ide.png") <
        linuxCandidates.indexOf("/usr/share/icons/hicolor/256x256/apps/orca-ide.png")
    );

    const macCandidates = getLocalOrcaIconCandidates({
      platform: "darwin",
      homeDir: "/Users/alice",
      env: {}
    });
    assert.ok(macCandidates.some((p) => p.endsWith("Orca.app/Contents/Resources/orca-ide.png")));

    const winCandidates = getLocalOrcaIconCandidates({
      platform: "win32",
      homeDir: "C:\\Users\\alice",
      resourcesPath: "C:\\Users\\alice\\AppData\\Local\\Programs\\orca\\resources",
      env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" }
    });
    assert.ok(winCandidates.some((p) => p.includes("orca-ide.png")));
    assert.ok(
      winCandidates.includes(
        "C:\\Users\\alice\\AppData\\Local\\Programs\\orca\\resources\\app.asar.unpacked\\resources\\app-icons\\orca-blue.png"
      )
    );
    assert.ok(
      winCandidates.includes(
        "C:\\Users\\alice\\AppData\\Local\\Programs\\orca\\resources\\app.asar.unpacked\\resources\\icon.png"
      )
    );
  });

  test("resolves Windows Orca CLI from resourcesPath, execPath, ORCA_CLI_COMMAND, and userData without hitting GUI orca.exe", () => {
    const winResourcesBin =
      "C:\\Users\\itako\\AppData\\Local\\Programs\\orca\\resources\\bin\\orca.exe";
    const winUserDataCmd = "C:\\Users\\itako\\AppData\\Roaming\\Orca\\cli\\bin\\orca.cmd";
    const winLocalAppDataBin =
      "C:\\Users\\itako\\AppData\\Local\\Programs\\Orca\\resources\\bin\\orca.exe";

    // 1. Packaged Windows worker (ORCA_CLI_COMMAND stripped by Orca plugin host, resourcesPath set)
    assert.equal(
      resolveDefaultOrcaCliCommand({
        platform: "win32",
        homeDir: "C:\\Users\\itako",
        resourcesPath: "C:\\Users\\itako\\AppData\\Local\\Programs\\orca\\resources",
        env: { ORCA_USER_DATA_PATH: "C:\\Users\\itako\\AppData\\Roaming\\Orca" },
        existsSync: (p) => p === winResourcesBin || p === winUserDataCmd
      }),
      winResourcesBin
    );

    // 2. Derived from execPath when resourcesPath is omitted
    assert.equal(
      resolveDefaultOrcaCliCommand({
        platform: "win32",
        homeDir: "C:\\Users\\itako",
        execPath: "C:\\Users\\itako\\AppData\\Local\\Programs\\orca\\Orca.exe",
        env: {},
        existsSync: (p) => p === winResourcesBin
      }),
      winResourcesBin
    );

    // 3. Explicit ORCA_CLI_COMMAND takes precedence when valid
    assert.equal(
      resolveDefaultOrcaCliCommand({
        platform: "win32",
        homeDir: "C:\\Users\\itako",
        resourcesPath: "C:\\Users\\itako\\AppData\\Local\\Programs\\orca\\resources",
        env: { ORCA_CLI_COMMAND: winUserDataCmd },
        existsSync: (p) => p === winResourcesBin || p === winUserDataCmd
      }),
      winUserDataCmd
    );

    // 4. Stale non-existent ORCA_CLI_COMMAND path is ignored in favor of resources\bin\orca.exe
    assert.equal(
      resolveDefaultOrcaCliCommand({
        platform: "win32",
        homeDir: "C:\\Users\\itako",
        resourcesPath: "C:\\Users\\itako\\AppData\\Local\\Programs\\orca\\resources",
        env: { ORCA_CLI_COMMAND: "C:\\missing\\orca.exe" },
        existsSync: (p) => p === winResourcesBin
      }),
      winResourcesBin
    );

    // 5. Dev/wrapper fallback via ORCA_USER_DATA_PATH\cli\bin\orca.cmd
    assert.equal(
      resolveDefaultOrcaCliCommand({
        platform: "win32",
        homeDir: "C:\\Users\\itako",
        env: { ORCA_USER_DATA_PATH: "C:\\Users\\itako\\AppData\\Roaming\\Orca" },
        existsSync: (p) => p === winUserDataCmd
      }),
      winUserDataCmd
    );

    // 6. Standard LOCALAPPDATA fallback when resourcesPath/execPath are absent
    assert.equal(
      resolveDefaultOrcaCliCommand({
        platform: "win32",
        homeDir: "C:\\Users\\itako",
        env: { LOCALAPPDATA: "C:\\Users\\itako\\AppData\\Local" },
        existsSync: (p) => p === winLocalAppDataBin
      }),
      winLocalAppDataBin
    );

    // 7. User setting override wins over automatic detection
    const overridden = resolveConfigFromSettings(
      { orcaCliCommand: "C:\\custom\\orca.cmd" },
      {
        platform: "win32",
        homeDir: "C:\\Users\\itako",
        resourcesPath: "C:\\Users\\itako\\AppData\\Local\\Programs\\orca\\resources",
        env: {},
        existsSync: (p) => p === winResourcesBin,
        localOrcaIconCandidates: []
      }
    );
    assert.equal(overridden.orcaCliCommand, "C:\\custom\\orca.cmd");
  });

  test("resolves Orca CLI for macOS/Linux and Tailscale CLI for Windows", () => {
    assert.equal(
      resolveDefaultOrcaCliCommand({
        platform: "darwin",
        homeDir: "/Users/alice",
        resourcesPath: "/Applications/Orca.app/Contents/Resources",
        env: {},
        existsSync: (p) => p === "/Applications/Orca.app/Contents/Resources/bin/orca"
      }),
      "/Applications/Orca.app/Contents/Resources/bin/orca"
    );

    assert.equal(
      resolveDefaultOrcaCliCommand({
        platform: "linux",
        homeDir: "/home/alice",
        resourcesPath: "/opt/Orca/resources",
        env: {},
        existsSync: (p) => p === "/opt/Orca/resources/bin/orca-ide"
      }),
      "/opt/Orca/resources/bin/orca-ide"
    );

    assert.equal(
      resolveDefaultTailscaleCommand({
        platform: "win32",
        env: { ProgramFiles: "C:\\Program Files" },
        existsSync: (p) => p === "C:\\Program Files\\Tailscale\\tailscale.exe"
      }),
      "C:\\Program Files\\Tailscale\\tailscale.exe"
    );

    assert.equal(
      resolveDefaultTailscaleCommand({
        platform: "win32",
        env: { ProgramFiles: "C:\\Program Files" },
        existsSync: () => false
      }),
      "tailscale"
    );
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

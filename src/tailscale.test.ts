import { assert, describe, test } from "orca/testing";
import {
  buildSanitizedChildEnv,
  defaultCliRunner,
  disableTailscaleServe,
  enableTailscaleServe,
  inspectTailscaleServePort,
  parseTailscaleStatusJson,
  prepareCliInvocation,
  type CliRunner
} from "./tailscale.ts";

const SAMPLE_NODE_STATUS = JSON.stringify({
  BackendState: "Running",
  Self: {
    HostName: "itako-orca-server",
    DNSName: "itako-orca-server.tailbb8253.ts.net."
  }
});

const SAMPLE_SERVE_443_BRIDGE = JSON.stringify({
  TCP: {
    "443": { HTTPS: true }
  },
  Web: {
    "itako-orca-server.tailbb8253.ts.net:443": {
      Handlers: {
        "/": { Proxy: "http://127.0.0.1:48731" }
      }
    }
  }
});

describe("tailscale.ts", () => {
  test("parses tailscale status --json and strips trailing dot from DNSName", () => {
    const parsed = parseTailscaleStatusJson(SAMPLE_NODE_STATUS);
    assert.deepEqual(parsed, {
      backendState: "Running",
      running: true,
      hostName: "itako-orca-server",
      dnsName: "itako-orca-server.tailbb8253.ts.net"
    });
  });

  test("detects conflict on port 443 used by orca-social-bridge and suggests free port 8443", () => {
    const inspected = inspectTailscaleServePort({
      serveJson: SAMPLE_SERVE_443_BRIDGE,
      httpsPort: 443,
      proxyPort: 6769
    });
    assert.equal(inspected.portState, "conflict");
    assert.equal(inspected.existingTarget, "http://127.0.0.1:48731");
    assert.ok(inspected.conflictMessage?.includes("443"));
    assert.ok(inspected.conflictMessage?.includes("http://127.0.0.1:48731"));
    assert.ok(inspected.conflictMessage?.includes("8443"));
  });

  test("treats port 8443 as not_configured while preserving otherServedPorts", () => {
    const inspected = inspectTailscaleServePort({
      serveJson: SAMPLE_SERVE_443_BRIDGE,
      httpsPort: 8443,
      proxyPort: 6769
    });
    assert.equal(inspected.portState, "not_configured");
    assert.deepEqual(inspected.otherServedPorts, [
      { port: 443, target: "http://127.0.0.1:48731" }
    ]);
  });

  test("recognizes localhost or 127.0.0.1 pointing to proxyPort as serving_this_proxy", () => {
    const serveJson = JSON.stringify({
      TCP: { "8443": { HTTPS: true } },
      Web: {
        "itako-orca-server.tailbb8253.ts.net:8443": {
          Handlers: { "/": { Proxy: "http://localhost:6769/" } }
        }
      }
    });
    const inspected = inspectTailscaleServePort({
      serveJson,
      httpsPort: 8443,
      proxyPort: 6769
    });
    assert.equal(inspected.portState, "serving_this_proxy");
  });

  test("detects Foreground (even on matching proxyPort) and AllowFunnel conflicts", () => {
    const fgJson = JSON.stringify({
      Foreground: {
        abc: {
          TCP: { "8443": { HTTPS: true } },
          Web: {
            "node.ts.net:8443": {
              Handlers: { "/": { Proxy: "http://127.0.0.1:6769" } }
            }
          }
        }
      }
    });
    const fg = inspectTailscaleServePort({
      serveJson: fgJson,
      httpsPort: 8443,
      proxyPort: 6769
    });
    assert.equal(fg.portState, "conflict");
    assert.ok(fg.existingTarget?.includes("foreground serve session"));

    const funnelJson = JSON.stringify({
      TCP: { "8443": { HTTPS: true } },
      AllowFunnel: { "node.ts.net:8443": true },
      Web: {
        "node.ts.net:8443": {
          Handlers: { "/": { Proxy: "http://127.0.0.1:6769" } }
        }
      }
    });
    const funnel = inspectTailscaleServePort({
      serveJson: funnelJson,
      httpsPort: 8443,
      proxyPort: 6769
    });
    assert.equal(funnel.portState, "conflict");
  });

  test("enableTailscaleServe refuses on port conflict without invoking tailscale serve", async () => {
    const calls: string[][] = [];
    const runner: CliRunner = async (_cmd, args) => {
      calls.push([...args]);
      if (args[0] === "status") {
        return { stdout: SAMPLE_NODE_STATUS, stderr: "" };
      }
      if (args[0] === "serve" && args[1] === "status") {
        return { stdout: SAMPLE_SERVE_443_BRIDGE, stderr: "" };
      }
      throw new Error(`Unexpected command: ${args.join(" ")}`);
    };

    await assert.rejects(
      () =>
        enableTailscaleServe({
          tailscaleCommand: "tailscale",
          httpsPort: 443,
          proxyPort: 6769,
          runner
        }),
      /Port 443 is already served for http:\/\/127\.0\.0\.1:48731/
    );

    assert.deepEqual(calls, [
      ["status", "--json"],
      ["serve", "status", "--json"]
    ]);
  });

  test("enableTailscaleServe and disableTailscaleServe only touch target port and never reset/funnel", async () => {
    let serveState = SAMPLE_SERVE_443_BRIDGE;
    const calls: string[][] = [];
    const runner: CliRunner = async (_cmd, args) => {
      calls.push([...args]);
      if (args[0] === "status") {
        return { stdout: SAMPLE_NODE_STATUS, stderr: "" };
      }
      if (args[0] === "serve" && args[1] === "status") {
        return { stdout: serveState, stderr: "" };
      }
      if (args[0] === "serve" && args.includes("--https=8443") && args.includes("off")) {
        serveState = SAMPLE_SERVE_443_BRIDGE;
        return { stdout: "", stderr: "" };
      }
      if (args[0] === "serve" && args.includes("--https=8443")) {
        serveState = JSON.stringify({
          TCP: { "443": { HTTPS: true }, "8443": { HTTPS: true } },
          Web: {
            "itako-orca-server.tailbb8253.ts.net:443": {
              Handlers: { "/": { Proxy: "http://127.0.0.1:48731" } }
            },
            "itako-orca-server.tailbb8253.ts.net:8443": {
              Handlers: { "/": { Proxy: "http://127.0.0.1:6769" } }
            }
          }
        });
        return { stdout: "", stderr: "" };
      }
      throw new Error(`Unexpected command: ${args.join(" ")}`);
    };

    const enabled = await enableTailscaleServe({
      tailscaleCommand: "tailscale",
      httpsPort: 8443,
      proxyPort: 6769,
      runner
    });
    assert.equal(enabled.changed, true);
    assert.equal(enabled.status.portState, "serving_this_proxy");

    // Refuses to disable port 443 because it belongs to orca-social-bridge
    await assert.rejects(
      () =>
        disableTailscaleServe({
          tailscaleCommand: "tailscale",
          httpsPort: 443,
          proxyPort: 6769,
          runner
        }),
      /Refusing to disable port 443/
    );

    const disabled = await disableTailscaleServe({
      tailscaleCommand: "tailscale",
      httpsPort: 8443,
      proxyPort: 6769,
      runner
    });
    assert.equal(disabled.changed, true);
    assert.equal(disabled.status.portState, "not_configured");
    assert.equal(
      calls.some((c) => c.includes("reset") || c.includes("funnel")),
      false
    );
  });

  test("buildSanitizedChildEnv strips ELECTRON_RUN_AS_NODE and Node host flags while preserving Orca context", () => {
    const clean = buildSanitizedChildEnv({
      ELECTRON_RUN_AS_NODE: "1",
      electron_run_as_node: "1",
      NODE_OPTIONS: "--require /bad.js",
      NODE_REPL_EXTERNAL_MODULE: "evil",
      BUN_BE_BUN: "1",
      ORCA_USER_DATA_PATH: "C:\\Users\\itako\\AppData\\Roaming\\Orca",
      PATH: "C:\\Windows\\System32",
      ComSpec: "C:\\Windows\\System32\\cmd.exe"
    });

    assert.equal(clean.ELECTRON_RUN_AS_NODE, undefined);
    assert.equal(clean.electron_run_as_node, undefined);
    assert.equal(clean.NODE_OPTIONS, undefined);
    assert.equal(clean.NODE_REPL_EXTERNAL_MODULE, undefined);
    assert.equal(clean.BUN_BE_BUN, undefined);
    assert.equal(clean.ORCA_USER_DATA_PATH, "C:\\Users\\itako\\AppData\\Roaming\\Orca");
    assert.equal(clean.PATH, "C:\\Windows\\System32");
    assert.equal(clean.ComSpec, "C:\\Windows\\System32\\cmd.exe");
  });

  test("prepareCliInvocation handles Windows .exe, PATH lookup skipping cwd, .cmd via cmd.exe, and unsafe char refusal", () => {
    const winExe = "C:\\Users\\itako\\AppData\\Local\\Programs\\orca\\resources\\bin\\orca.exe";
    const direct = prepareCliInvocation(
      winExe,
      ["pair", "--address", "wss://desktop-sh4vmeq.tailbb8253.ts.net", "--json"],
      {
        platform: "win32",
        tmpDir: "C:\\Users\\itako\\AppData\\Local\\Temp",
        env: {
          ELECTRON_RUN_AS_NODE: "1",
          ORCA_USER_DATA_PATH: "C:\\Users\\itako\\AppData\\Roaming\\Orca",
          PATH: "C:\\Users\\itako\\AppData\\Local\\Programs\\orca\\resources\\bin"
        }
      }
    );
    assert.equal(direct.command, winExe);
    assert.deepEqual(direct.args, [
      "pair",
      "--address",
      "wss://desktop-sh4vmeq.tailbb8253.ts.net",
      "--json"
    ]);
    assert.equal(direct.cwd, "C:\\Users\\itako\\AppData\\Local\\Temp");
    assert.equal(direct.windowsVerbatimArguments, undefined);
    assert.equal(direct.env.ELECTRON_RUN_AS_NODE, undefined);

    // Bare "orca" resolves from PATH (never cwd), hitting resources\bin\orca.exe
    const bareFromPath = prepareCliInvocation("orca", ["pair", "--json"], {
      platform: "win32",
      tmpDir: "C:\\Users\\itako\\AppData\\Local\\Temp",
      env: {
        ELECTRON_RUN_AS_NODE: "1",
        Path: ".;C:\\Users\\itako\\AppData\\Local\\Programs\\orca\\resources\\bin",
        PATHEXT: ".COM;.EXE;.BAT;.CMD"
      },
      isExecutableFile: (p) => p === winExe
    });
    assert.equal(bareFromPath.command, winExe);
    assert.equal(bareFromPath.cwd, "C:\\Users\\itako\\AppData\\Local\\Temp");
    assert.equal(bareFromPath.windowsVerbatimArguments, undefined);

    // .cmd wrapper runs safely via ComSpec /d /s /c with windowsVerbatimArguments
    const winCmd = "C:\\Users\\itako\\AppData\\Roaming\\Orca\\cli\\bin\\orca.cmd";
    const batch = prepareCliInvocation(
      "orca",
      ["pair", "--address", "wss://node.ts.net", "--json"],
      {
        platform: "win32",
        tmpDir: "C:\\Users\\itako\\AppData\\Local\\Temp",
        env: {
          ELECTRON_RUN_AS_NODE: "1",
          ComSpec: "C:\\Windows\\System32\\cmd.exe",
          PATH: "C:\\Users\\itako\\AppData\\Roaming\\Orca\\cli\\bin"
        },
        isExecutableFile: (p) => p === winCmd
      }
    );
    assert.equal(batch.command, "C:\\Windows\\System32\\cmd.exe");
    assert.equal(batch.windowsVerbatimArguments, true);
    assert.equal(batch.cwd, "C:\\Users\\itako\\AppData\\Local\\Temp");
    assert.equal(batch.env.ELECTRON_RUN_AS_NODE, undefined);
    assert.deepEqual(batch.args, [
      "/d",
      "/s",
      "/c",
      `""${winCmd}" "pair" "--address" "wss://node.ts.net" "--json""`
    ]);

    // Relative command paths and relative PATH entries are resolved against callerCwd before switching cwd to tmpDir
    const relCmd = prepareCliInvocation(".\\tools\\orca.exe", ["pair", "--json"], {
      platform: "win32",
      callerCwd: "C:\\workspace\\repo",
      tmpDir: "C:\\Users\\itako\\AppData\\Local\\Temp",
      env: {}
    });
    assert.equal(relCmd.command, "C:\\workspace\\repo\\tools\\orca.exe");
    assert.equal(relCmd.cwd, "C:\\Users\\itako\\AppData\\Local\\Temp");

    const relPathEntry = prepareCliInvocation("orca", ["pair", "--json"], {
      platform: "win32",
      callerCwd: "C:\\workspace\\repo",
      tmpDir: "C:\\Users\\itako\\AppData\\Local\\Temp",
      env: { PATH: ".\\bin" },
      isExecutableFile: (p) => p === "C:\\workspace\\repo\\bin\\orca.exe"
    });
    assert.equal(relPathEntry.command, "C:\\workspace\\repo\\bin\\orca.exe");

    // Unsafe characters in .cmd arguments are rejected
    assert.throws(
      () =>
        prepareCliInvocation(winCmd, ["pair", "--address", "wss://a&calc.exe%PATH%"], {
          platform: "win32",
          tmpDir: "C:\\Temp",
          env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" }
        }),
      /unsafe argument characters/i
    );

    // POSIX invocation strips ELECTRON_RUN_AS_NODE without changing command or cwd
    const linux = prepareCliInvocation("/opt/Orca/resources/bin/orca-ide", ["pair", "--json"], {
      platform: "linux",
      env: { ELECTRON_RUN_AS_NODE: "1", HOME: "/home/itako" }
    });
    assert.equal(linux.command, "/opt/Orca/resources/bin/orca-ide");
    assert.equal(linux.cwd, undefined);
    assert.equal(linux.env.ELECTRON_RUN_AS_NODE, undefined);
  });

  test("defaultCliRunner strips inherited ELECTRON_RUN_AS_NODE in real subprocess execution", async () => {
    if (process.versions?.electron) {
      // Under Electron-hosted test runners (when no system node is installed), stripping ELECTRON_RUN_AS_NODE would launch the Electron GUI.
      return;
    }
    const prevRunAsNode = process.env.ELECTRON_RUN_AS_NODE;
    const prevUserData = process.env.ORCA_USER_DATA_PATH;
    process.env.ELECTRON_RUN_AS_NODE = "1";
    process.env.ORCA_USER_DATA_PATH = "/tmp/orca-user-data";
    try {
      const { stdout } = await defaultCliRunner(process.execPath, [
        "-e",
        "process.stdout.write(JSON.stringify({ runAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null, userData: process.env.ORCA_USER_DATA_PATH ?? null }))"
      ]);
      const parsed = JSON.parse(stdout) as { runAsNode: string | null; userData: string | null };
      assert.equal(parsed.runAsNode, null);
      assert.equal(parsed.userData, "/tmp/orca-user-data");
    } finally {
      if (prevRunAsNode === undefined) {
        delete process.env.ELECTRON_RUN_AS_NODE;
      } else {
        process.env.ELECTRON_RUN_AS_NODE = prevRunAsNode;
      }
      if (prevUserData === undefined) {
        delete process.env.ORCA_USER_DATA_PATH;
      } else {
        process.env.ORCA_USER_DATA_PATH = prevUserData;
      }
    }
  });
});

import { assert, describe, test } from "orca/testing";
import {
  disableTailscaleServe,
  enableTailscaleServe,
  inspectTailscaleServePort,
  parseTailscaleStatusJson,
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
});

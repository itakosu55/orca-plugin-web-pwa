import { assert, describe, test } from "orca/testing";
import {
  buildWebClientPairingUrl,
  generateWssPairingLink,
  parseOrcaPairJson
} from "./pairing.ts";

describe("pairing.ts", () => {
  test("constructs web client pairing URL from origin and pairingUrl", () => {
    const url = buildWebClientPairingUrl(
      "https://itako-orca-server.tailbb8253.ts.net:8443/",
      "orca://pair?code=abc123"
    );
    assert.equal(
      url,
      "https://itako-orca-server.tailbb8253.ts.net:8443/web-index.html#pairing=orca%3A%2F%2Fpair%3Fcode%3Dabc123"
    );
  });

  test("parses orca pair --json output and invokes CLI with wss address", async () => {
    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    const result = await generateWssPairingLink({
      orcaCliCommand: "orca",
      wssAddress: "wss://itako-orca-server.tailbb8253.ts.net:8443",
      publicOrigin: "https://itako-orca-server.tailbb8253.ts.net:8443",
      nowMs: 12345,
      runner: async (cmd, args) => {
        calls.push({ cmd, args });
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              available: true,
              pairingUrl: "orca://pair?code=test-token",
              endpoint: "wss://itako-orca-server.tailbb8253.ts.net:8443",
              deviceId: "dev-1",
              webClientUrl:
                "https://itako-orca-server.tailbb8253.ts.net:8443/web-index.html#pairing=orca%3A%2F%2Fpair%3Fcode%3Dtest-token"
            }
          }),
          stderr: ""
        };
      }
    });

    assert.deepEqual(calls, [
      {
        cmd: "orca",
        args: [
          "pair",
          "--address",
          "wss://itako-orca-server.tailbb8253.ts.net:8443",
          "--json"
        ]
      }
    ]);
    assert.equal(result.generatedAtMs, 12345);
    assert.equal(result.deviceId, "dev-1");
    assert.equal(
      result.webClientUrl,
      "https://itako-orca-server.tailbb8253.ts.net:8443/web-index.html#pairing=orca%3A%2F%2Fpair%3Fcode%3Dtest-token"
    );
  });

  test("reconstructs webClientUrl if missing, mismatched origin, or missing pairing fragment", () => {
    const parsed = parseOrcaPairJson({
      rawJson: JSON.stringify({
        ok: true,
        result: {
          pairingUrl: "orca://pair?code=xyz",
          webClientUrl: "https://wrong.example.com/web-index.html#pairing=..."
        }
      }),
      publicOrigin: "https://node.tail.ts.net",
      fallbackWssAddress: "wss://node.tail.ts.net",
      nowMs: 999
    });
    assert.equal(
      parsed.webClientUrl,
      "https://node.tail.ts.net/web-index.html#pairing=orca%3A%2F%2Fpair%3Fcode%3Dxyz"
    );
    assert.equal(parsed.endpoint, "wss://node.tail.ts.net");

    const sameOriginNoFragment = parseOrcaPairJson({
      rawJson: JSON.stringify({
        ok: true,
        result: {
          pairingUrl: "orca://pair?code=xyz",
          webClientUrl: "https://node.tail.ts.net/web-index.html"
        }
      }),
      publicOrigin: "https://node.tail.ts.net",
      fallbackWssAddress: "wss://node.tail.ts.net",
      nowMs: 1000
    });
    assert.equal(
      sameOriginNoFragment.webClientUrl,
      "https://node.tail.ts.net/web-index.html#pairing=orca%3A%2F%2Fpair%3Fcode%3Dxyz"
    );
  });

  test("redacts pairing tokens if CLI fails after emitting secret output", async () => {
    await assert.rejects(
      () =>
        generateWssPairingLink({
          orcaCliCommand: "orca",
          wssAddress: "wss://node.tail.ts.net:8443",
          publicOrigin: "https://node.tail.ts.net:8443",
          runner: async () => {
            throw new Error(
              'Command failed: orca://pair?code=topsecret deviceToken="abc123" #pairing=orca%3A%2F%2Fpair%3Fcode%3Dtopsecret'
            );
          }
        }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.equal(msg.includes("topsecret"), false);
        assert.equal(msg.includes("abc123"), false);
        assert.ok(msg.includes("[REDACTED]"));
        return true;
      }
    );
  });

  test("invokes resolved Windows resources/bin/orca.exe CLI command cleanly", async () => {
    const winCli = "C:\\Users\\itako\\AppData\\Local\\Programs\\orca\\resources\\bin\\orca.exe";
    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    const res = await generateWssPairingLink({
      orcaCliCommand: winCli,
      wssAddress: "wss://desktop-sh4vmeq.tailbb8253.ts.net",
      publicOrigin: "https://desktop-sh4vmeq.tailbb8253.ts.net",
      nowMs: 5555,
      runner: async (cmd, args) => {
        calls.push({ cmd, args });
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              available: true,
              pairingUrl: "orca://pair?code=win-sample-token",
              endpoint: "wss://desktop-sh4vmeq.tailbb8253.ts.net",
              deviceId: "win-dev-1"
            }
          }),
          stderr: ""
        };
      }
    });

    assert.deepEqual(calls, [
      {
        cmd: winCli,
        args: ["pair", "--address", "wss://desktop-sh4vmeq.tailbb8253.ts.net", "--json"]
      }
    ]);
    assert.equal(
      res.webClientUrl,
      "https://desktop-sh4vmeq.tailbb8253.ts.net/web-index.html#pairing=orca%3A%2F%2Fpair%3Fcode%3Dwin-sample-token"
    );
  });
});

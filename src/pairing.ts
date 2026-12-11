import type { PairingLinkResult } from "./protocol.ts";
import { defaultCliRunner, type CliRunner } from "./tailscale.ts";

export function buildWebClientPairingUrl(publicOrigin: string, pairingUrl: string): string {
  const cleanOrigin = publicOrigin.trim().replace(/\/+$/, "");
  if (!cleanOrigin.startsWith("https://")) {
    throw new Error(`Invalid publicOrigin "${publicOrigin}": expected https:// origin`);
  }
  const cleanPairing = pairingUrl.trim();
  if (!cleanPairing.startsWith("orca://")) {
    throw new Error("Invalid pairingUrl returned by orca pair");
  }
  return `${cleanOrigin}/web-index.html#pairing=${encodeURIComponent(cleanPairing)}`;
}

export function parseOrcaPairJson(input: {
  rawJson: string;
  publicOrigin: string;
  fallbackWssAddress: string;
  nowMs?: number;
}): PairingLinkResult {
  const parsed: unknown = JSON.parse(input.rawJson.trim());
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid orca pair --json output: expected JSON object");
  }
  const envelope = parsed as Record<string, unknown>;
  if (envelope.ok !== true || !envelope.result || typeof envelope.result !== "object") {
    const errMsg =
      typeof envelope.error === "string" && envelope.error.trim()
        ? envelope.error.trim()
        : "orca pair did not return an ok result";
    throw new Error(errMsg);
  }

  const result = envelope.result as Record<string, unknown>;
  const pairingUrl = typeof result.pairingUrl === "string" ? result.pairingUrl.trim() : "";
  if (!pairingUrl.startsWith("orca://")) {
    throw new Error("orca pair result did not include a valid pairingUrl");
  }

  const cleanOrigin = input.publicOrigin.trim().replace(/\/+$/, "");
  const expectedWebClientUrl = buildWebClientPairingUrl(cleanOrigin, pairingUrl);
  const rawWebClientUrl =
    typeof result.webClientUrl === "string" ? result.webClientUrl.trim() : "";
  const webClientUrl =
    rawWebClientUrl === expectedWebClientUrl ? rawWebClientUrl : expectedWebClientUrl;

  const endpoint =
    typeof result.endpoint === "string" && result.endpoint.trim()
      ? result.endpoint.trim()
      : input.fallbackWssAddress;

  const deviceId =
    typeof result.deviceId === "string" && result.deviceId.trim()
      ? result.deviceId.trim()
      : null;

  return {
    webClientUrl,
    pairingUrl,
    endpoint,
    deviceId,
    generatedAtMs: input.nowMs ?? Date.now()
  };
}

function sanitizePairingErrorText(raw: string): string {
  return raw
    .replace(/orca:\/\/pair[^\s"'&]*/gi, "orca://pair?[REDACTED]")
    .replace(/(#?pairing=)[^\s"']*/gi, "$1[REDACTED]")
    .replace(/(deviceToken["']?\s*[:=]\s*["']?)[^"',}\s]+/gi, "$1[REDACTED]")
    .replace(/(code=)[^\s"'&]+/gi, "$1[REDACTED]");
}

export async function generateWssPairingLink(options: {
  orcaCliCommand: string;
  wssAddress: string;
  publicOrigin: string;
  runner?: CliRunner;
  nowMs?: number;
}): Promise<PairingLinkResult> {
  const runner = options.runner ?? defaultCliRunner;
  let stdout: string;
  try {
    const res = await runner(
      options.orcaCliCommand,
      ["pair", "--address", options.wssAddress, "--json"],
      10_000
    );
    stdout = res.stdout;
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    throw new Error(sanitizePairingErrorText(rawMsg));
  }
  try {
    return parseOrcaPairJson({
      rawJson: stdout,
      publicOrigin: options.publicOrigin,
      fallbackWssAddress: options.wssAddress,
      nowMs: options.nowMs
    });
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    throw new Error(sanitizePairingErrorText(rawMsg));
  }
}

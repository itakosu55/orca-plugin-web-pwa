import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { getEnvValue, isRegularFileSync } from "./config.ts";
import type { ServedPortSummary, ServePortState, TailscaleServeStatus } from "./protocol.ts";

const execFileAsync = promisify(execFile);

const STRIPPED_CHILD_ENV_KEYS = new Set([
  "ELECTRON_RUN_AS_NODE",
  "NODE_OPTIONS",
  "NODE_REPL_EXTERNAL_MODULE",
  "BUN_BE_BUN"
]);

const UNSAFE_WIN_CMD_CHARS_RE = /[\r\n\0"%!]/;

export function buildSanitizedChildEnv(
  baseEnv: Record<string, string | undefined> = process.env
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) {
      continue;
    }
    if (STRIPPED_CHILD_ENV_KEYS.has(key.toUpperCase())) {
      continue;
    }
    out[key] = value;
  }
  return out;
}

export function isWindowsBatchCommand(command: string): boolean {
  return /\.(?:cmd|bat)$/i.test(command.trim());
}

export function resolveCommandOnWindowsPath(
  command: string,
  env: Record<string, string | undefined>,
  isExecutableFile: (filePath: string) => boolean = isRegularFileSync,
  callerCwd?: string
): string {
  const trimmed = command.trim();
  if (!trimmed) {
    return trimmed;
  }
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes(":")) {
    if (callerCwd && !path.win32.isAbsolute(trimmed)) {
      return path.win32.resolve(callerCwd, trimmed);
    }
    return trimmed;
  }

  const rawPath = getEnvValue(env, "PATH", "win32") ?? "";
  if (!rawPath.trim()) {
    return trimmed;
  }

  const rawPathExt = getEnvValue(env, "PATHEXT", "win32") ?? ".COM;.EXE;.BAT;.CMD";
  const pathExts = rawPathExt
    .split(";")
    .map((ext) => ext.trim())
    .filter((ext) => ext.length > 0)
    .map((ext) => (ext.startsWith(".") ? ext : `.${ext}`));

  const lowerCmd = trimmed.toLowerCase();
  const hasKnownExt =
    pathExts.some((ext) => lowerCmd.endsWith(ext.toLowerCase())) ||
    /\.(?:exe|cmd|bat|com)$/i.test(lowerCmd);

  const dirs = rawPath
    .split(";")
    .map((d) => d.trim().replace(/^"(.*)"$/, "$1"))
    .filter((d) => d.length > 0 && d !== ".")
    .map((d) => (callerCwd && !path.win32.isAbsolute(d) ? path.win32.resolve(callerCwd, d) : d));

  for (const dir of dirs) {
    const candidates: string[] = [];
    if (hasKnownExt) {
      candidates.push(path.win32.join(dir, trimmed));
    } else {
      for (const ext of pathExts) {
        const lowerExt = ext.toLowerCase();
        candidates.push(path.win32.join(dir, `${trimmed}${lowerExt}`));
        if (ext !== lowerExt) {
          candidates.push(path.win32.join(dir, `${trimmed}${ext}`));
        }
      }
    }
    for (const candidate of candidates) {
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }

  return trimmed;
}

function quoteWindowsCmdToken(token: string): string {
  if (UNSAFE_WIN_CMD_CHARS_RE.test(token)) {
    throw new Error("Refusing to invoke Windows batch command with unsafe argument characters");
  }
  return `"${token.replace(/(\\+)$/, "$1$1")}"`;
}

export function formatWindowsCmdCommandLine(
  command: string,
  args: readonly string[]
): string {
  const inner = [command, ...args].map(quoteWindowsCmdToken).join(" ");
  return `"${inner}"`;
}

export interface PreparedCliInvocation {
  command: string;
  args: string[];
  env: Record<string, string | undefined>;
  cwd?: string;
  windowsVerbatimArguments?: boolean;
}

export function prepareCliInvocation(
  command: string,
  args: readonly string[],
  options: {
    platform?: string;
    env?: Record<string, string | undefined>;
    callerCwd?: string;
    tmpDir?: string;
    isExecutableFile?: (filePath: string) => boolean;
  } = {}
): PreparedCliInvocation {
  const platform = options.platform ?? process.platform;
  const env = buildSanitizedChildEnv(options.env ?? process.env);

  if (platform !== "win32") {
    return {
      command,
      args: [...args],
      env
    };
  }

  const callerCwd = options.callerCwd ?? process.cwd();
  const resolvedCommand = resolveCommandOnWindowsPath(
    command,
    env,
    options.isExecutableFile ?? isRegularFileSync,
    callerCwd
  );
  const cwd = options.tmpDir ?? os.tmpdir();

  if (isWindowsBatchCommand(resolvedCommand)) {
    const comspec = (getEnvValue(env, "ComSpec", platform) ?? "cmd.exe").trim() || "cmd.exe";
    return {
      command: comspec,
      args: ["/d", "/s", "/c", formatWindowsCmdCommandLine(resolvedCommand, args)],
      env,
      cwd,
      windowsVerbatimArguments: true
    };
  }

  return {
    command: resolvedCommand,
    args: [...args],
    env,
    cwd
  };
}

export type CliRunner = (
  command: string,
  args: readonly string[],
  timeoutMs?: number
) => Promise<{ stdout: string; stderr: string }>;

export const defaultCliRunner: CliRunner = async (command, args, timeoutMs = 8000) => {
  const prepared = prepareCliInvocation(command, args);
  return execFileAsync(prepared.command, prepared.args, {
    timeout: timeoutMs,
    maxBuffer: 2 * 1024 * 1024,
    env: prepared.env,
    ...(prepared.cwd ? { cwd: prepared.cwd } : {}),
    ...(prepared.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {})
  });
};

export interface ParsedTailscaleNode {
  backendState: string | null;
  running: boolean;
  hostName: string | null;
  dnsName: string | null;
}

export function parseTailscaleStatusJson(rawJson: string): ParsedTailscaleNode {
  const trimmed = rawJson.trim();
  if (!trimmed) {
    return { backendState: null, running: false, hostName: null, dnsName: null };
  }
  const parsed: unknown = JSON.parse(trimmed);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid tailscale status --json output: expected JSON object");
  }
  const obj = parsed as Record<string, unknown>;
  const backendState = typeof obj.BackendState === "string" ? obj.BackendState : null;
  const self =
    obj.Self && typeof obj.Self === "object" && !Array.isArray(obj.Self)
      ? (obj.Self as Record<string, unknown>)
      : null;

  const rawHost = self && typeof self.HostName === "string" ? self.HostName.trim() : "";
  const rawDns = self && typeof self.DNSName === "string" ? self.DNSName.trim() : "";
  const dnsName = rawDns.replace(/\.+$/, "") || null;

  return {
    backendState,
    running: backendState === "Running",
    hostName: rawHost || null,
    dnsName
  };
}

export function normalizeLocalProxyTarget(target: string): string {
  const trimmed = target.trim().replace(/\/+$/, "");
  const match = /^http:\/\/(127\.0\.0\.1|localhost):(\d+)$/i.exec(trimmed);
  if (match) {
    return `http://127.0.0.1:${match[2]}`;
  }
  return trimmed;
}

function parsePortFromWebKey(key: string): number | null {
  const idx = key.lastIndexOf(":");
  if (idx < 0) {
    return null;
  }
  const portNum = Number(key.slice(idx + 1));
  return Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535 ? portNum : null;
}

function describeWebHandlerTarget(handler: Record<string, unknown>): string {
  if (typeof handler.Proxy === "string" && handler.Proxy.trim()) {
    return handler.Proxy.trim();
  }
  if (typeof handler.Path === "string" && handler.Path.trim()) {
    return `path:${handler.Path.trim()}`;
  }
  if (typeof handler.Text === "string") {
    return "inline-text";
  }
  return "handler";
}

interface PortInspectionRecord {
  hasNonHttpsTcp: boolean;
  hasForegroundEntry: boolean;
  tcpDescription: string | null;
  funnelEnabled: boolean;
  handlers: Array<{ path: string; target: string; normalizedProxy: string | null }>;
}

function getOrCreateRecord(
  map: Map<number, PortInspectionRecord>,
  port: number
): PortInspectionRecord {
  let rec = map.get(port);
  if (!rec) {
    rec = {
      hasNonHttpsTcp: false,
      hasForegroundEntry: false,
      tcpDescription: null,
      funnelEnabled: false,
      handlers: []
    };
    map.set(port, rec);
  }
  return rec;
}

function collectServeConfigScope(
  scopeObj: Record<string, unknown>,
  ports: Map<number, PortInspectionRecord>,
  isForeground = false
): void {
  if (scopeObj.TCP && typeof scopeObj.TCP === "object" && !Array.isArray(scopeObj.TCP)) {
    for (const [portKey, rawEntry] of Object.entries(scopeObj.TCP as Record<string, unknown>)) {
      const port = Number(portKey);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        continue;
      }
      const rec = getOrCreateRecord(ports, port);
      if (isForeground) {
        rec.hasForegroundEntry = true;
      }
      if (rawEntry && typeof rawEntry === "object" && !Array.isArray(rawEntry)) {
        const entry = rawEntry as Record<string, unknown>;
        if (entry.HTTPS !== true) {
          rec.hasNonHttpsTcp = true;
          if (typeof entry.TCPForward === "string" && entry.TCPForward.trim()) {
            rec.tcpDescription = `tcp:${entry.TCPForward.trim()}`;
          } else if (entry.HTTP === true) {
            rec.tcpDescription = "http";
          } else {
            rec.tcpDescription = "tcp";
          }
        }
      }
    }
  }

  if (scopeObj.Web && typeof scopeObj.Web === "object" && !Array.isArray(scopeObj.Web)) {
    for (const [hostPort, rawEntry] of Object.entries(scopeObj.Web as Record<string, unknown>)) {
      const port = parsePortFromWebKey(hostPort);
      if (port === null || !rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
        continue;
      }
      const rec = getOrCreateRecord(ports, port);
      if (isForeground) {
        rec.hasForegroundEntry = true;
      }
      const entry = rawEntry as Record<string, unknown>;
      if (entry.Handlers && typeof entry.Handlers === "object" && !Array.isArray(entry.Handlers)) {
        for (const [mountPath, rawHandler] of Object.entries(
          entry.Handlers as Record<string, unknown>
        )) {
          if (!rawHandler || typeof rawHandler !== "object" || Array.isArray(rawHandler)) {
            continue;
          }
          const handler = rawHandler as Record<string, unknown>;
          const target = describeWebHandlerTarget(handler);
          const normalizedProxy =
            typeof handler.Proxy === "string" && handler.Proxy.trim()
              ? normalizeLocalProxyTarget(handler.Proxy)
              : null;
          rec.handlers.push({ path: mountPath, target, normalizedProxy });
        }
      }
    }
  }

  if (
    scopeObj.AllowFunnel &&
    typeof scopeObj.AllowFunnel === "object" &&
    !Array.isArray(scopeObj.AllowFunnel)
  ) {
    for (const [hostPort, enabled] of Object.entries(
      scopeObj.AllowFunnel as Record<string, unknown>
    )) {
      if (enabled !== true) {
        continue;
      }
      const port = parsePortFromWebKey(hostPort);
      if (port !== null) {
        const rec = getOrCreateRecord(ports, port);
        rec.funnelEnabled = true;
        if (isForeground) {
          rec.hasForegroundEntry = true;
        }
      }
    }
  }
}

export interface ServePortInspection {
  portState: Exclude<ServePortState, "unavailable">;
  expectedTarget: string;
  existingTarget: string | null;
  conflictMessage: string | null;
  otherServedPorts: ServedPortSummary[];
}

function suggestFreeHttpsPort(usedPorts: Set<number>): number {
  const candidates = [8443, 8444, 9443, 10443];
  for (const candidate of candidates) {
    if (!usedPorts.has(candidate)) {
      return candidate;
    }
  }
  for (let p = 8445; p <= 65535; p += 1) {
    if (!usedPorts.has(p)) {
      return p;
    }
  }
  return 8443;
}

export function inspectTailscaleServePort(input: {
  serveJson: string;
  httpsPort: number;
  proxyPort: number;
}): ServePortInspection {
  const expectedTarget = `http://127.0.0.1:${input.proxyPort}`;
  const trimmed = input.serveJson.trim();
  const ports = new Map<number, PortInspectionRecord>();

  if (trimmed.length > 0) {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Invalid tailscale serve status --json output: expected JSON object");
    }
    const root = parsed as Record<string, unknown>;
    collectServeConfigScope(root, ports);

    if (
      root.Foreground &&
      typeof root.Foreground === "object" &&
      !Array.isArray(root.Foreground)
    ) {
      for (const fgScope of Object.values(root.Foreground as Record<string, unknown>)) {
        if (fgScope && typeof fgScope === "object" && !Array.isArray(fgScope)) {
          collectServeConfigScope(fgScope as Record<string, unknown>, ports, true);
        }
      }
    }
  }

  const otherServedPorts: ServedPortSummary[] = [];
  for (const [port, rec] of [...ports.entries()].sort((a, b) => a[0] - b[0])) {
    if (port === input.httpsPort) {
      continue;
    }
    const targets: string[] = [];
    if (rec.tcpDescription) {
      targets.push(rec.tcpDescription);
    }
    for (const h of rec.handlers) {
      targets.push(h.path === "/" ? h.target : `${h.path} -> ${h.target}`);
    }
    if (targets.length > 0) {
      otherServedPorts.push({ port, target: targets.join(", ") });
    }
  }

  const targetRec = ports.get(input.httpsPort);
  if (!targetRec || (!targetRec.hasNonHttpsTcp && !targetRec.funnelEnabled && targetRec.handlers.length === 0)) {
    return {
      portState: "not_configured",
      expectedTarget,
      existingTarget: null,
      conflictMessage: null,
      otherServedPorts
    };
  }

  const isExactOurProxy =
    !targetRec.hasNonHttpsTcp &&
    !targetRec.hasForegroundEntry &&
    !targetRec.funnelEnabled &&
    targetRec.handlers.length === 1 &&
    targetRec.handlers[0].path === "/" &&
    targetRec.handlers[0].normalizedProxy === expectedTarget;

  if (isExactOurProxy) {
    return {
      portState: "serving_this_proxy",
      expectedTarget,
      existingTarget: expectedTarget,
      conflictMessage: null,
      otherServedPorts
    };
  }

  const conflictParts: string[] = [];
  if (targetRec.tcpDescription) {
    conflictParts.push(targetRec.tcpDescription);
  }
  for (const h of targetRec.handlers) {
    conflictParts.push(h.path === "/" ? h.target : `${h.path} -> ${h.target}`);
  }
  if (targetRec.hasForegroundEntry) {
    conflictParts.push("foreground serve session");
  }
  if (targetRec.funnelEnabled) {
    conflictParts.push("tailscale funnel enabled");
  }
  const existingTarget = conflictParts.join(", ") || "another service";
  const usedPorts = new Set<number>(ports.keys());
  usedPorts.add(input.httpsPort);
  const suggestedPort = suggestFreeHttpsPort(usedPorts);

  return {
    portState: "conflict",
    expectedTarget,
    existingTarget,
    conflictMessage: `Port ${input.httpsPort} is already served for ${existingTarget}. Choose a free port such as ${suggestedPort}.`,
    otherServedPorts
  };
}

export async function queryTailscaleServeStatus(options: {
  tailscaleCommand: string;
  httpsPort: number;
  proxyPort: number;
  runner?: CliRunner;
}): Promise<TailscaleServeStatus> {
  const runner = options.runner ?? defaultCliRunner;
  const expectedTarget = `http://127.0.0.1:${options.proxyPort}`;

  let node: ParsedTailscaleNode;
  try {
    const { stdout } = await runner(options.tailscaleCommand, ["status", "--json"]);
    node = parseTailscaleStatusJson(stdout);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      available: false,
      cliPath: options.tailscaleCommand,
      tailscaleRunning: false,
      backendState: null,
      hostName: null,
      dnsName: null,
      portState: "unavailable",
      httpsPort: options.httpsPort,
      expectedTarget,
      existingTarget: null,
      conflictMessage: null,
      error: message,
      otherServedPorts: []
    };
  }

  try {
    const { stdout } = await runner(options.tailscaleCommand, ["serve", "status", "--json"]);
    const inspected = inspectTailscaleServePort({
      serveJson: stdout,
      httpsPort: options.httpsPort,
      proxyPort: options.proxyPort
    });
    return {
      available: true,
      cliPath: options.tailscaleCommand,
      tailscaleRunning: node.running,
      backendState: node.backendState,
      hostName: node.hostName,
      dnsName: node.dnsName,
      portState: inspected.portState,
      httpsPort: options.httpsPort,
      expectedTarget: inspected.expectedTarget,
      existingTarget: inspected.existingTarget,
      conflictMessage: inspected.conflictMessage,
      error: null,
      otherServedPorts: inspected.otherServedPorts
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      available: true,
      cliPath: options.tailscaleCommand,
      tailscaleRunning: node.running,
      backendState: node.backendState,
      hostName: node.hostName,
      dnsName: node.dnsName,
      portState: "unavailable",
      httpsPort: options.httpsPort,
      expectedTarget,
      existingTarget: null,
      conflictMessage: null,
      error: message,
      otherServedPorts: []
    };
  }
}

export interface ServeMutationResult {
  changed: boolean;
  status: TailscaleServeStatus;
}

export async function enableTailscaleServe(options: {
  tailscaleCommand: string;
  httpsPort: number;
  proxyPort: number;
  runner?: CliRunner;
}): Promise<ServeMutationResult> {
  const runner = options.runner ?? defaultCliRunner;
  const current = await queryTailscaleServeStatus(options);

  if (!current.available) {
    throw new Error(current.error ?? "Tailscale CLI is unavailable");
  }
  if (!current.tailscaleRunning || !current.dnsName) {
    throw new Error(
      `Tailscale is not running (BackendState: ${current.backendState ?? "unknown"})`
    );
  }
  if (current.portState === "conflict") {
    throw new Error(
      current.conflictMessage ??
        `Port ${options.httpsPort} is already served for ${current.existingTarget ?? "another target"}.`
    );
  }
  if (current.portState === "unavailable") {
    throw new Error(current.error ?? "Failed to inspect Tailscale Serve status");
  }
  if (current.portState === "serving_this_proxy") {
    return { changed: false, status: current };
  }

  await runner(options.tailscaleCommand, [
    "serve",
    "--bg",
    "--yes",
    `--https=${options.httpsPort}`,
    current.expectedTarget
  ]);

  const updated = await queryTailscaleServeStatus(options);
  if (updated.portState === "conflict") {
    throw new Error(
      updated.conflictMessage ??
        `Port ${options.httpsPort} conflicts with ${updated.existingTarget ?? "another service"}.`
    );
  }
  if (updated.portState !== "serving_this_proxy") {
    throw new Error(
      updated.error ??
        `Tailscale Serve command completed, but port ${options.httpsPort} is in state "${updated.portState}".`
    );
  }

  return { changed: true, status: updated };
}

export async function disableTailscaleServe(options: {
  tailscaleCommand: string;
  httpsPort: number;
  proxyPort: number;
  runner?: CliRunner;
}): Promise<ServeMutationResult> {
  const runner = options.runner ?? defaultCliRunner;
  const current = await queryTailscaleServeStatus(options);

  if (!current.available) {
    throw new Error(current.error ?? "Tailscale CLI is unavailable");
  }
  if (current.portState === "conflict") {
    throw new Error(
      `Refusing to disable port ${options.httpsPort}: it is serving ${current.existingTarget ?? "another service"}, not ${current.expectedTarget}.`
    );
  }
  if (current.portState === "unavailable") {
    throw new Error(current.error ?? "Failed to inspect Tailscale Serve status");
  }
  if (current.portState === "not_configured") {
    return { changed: false, status: current };
  }

  await runner(options.tailscaleCommand, ["serve", `--https=${options.httpsPort}`, "off"]);
  const updated = await queryTailscaleServeStatus(options);
  if (updated.portState !== "not_configured") {
    throw new Error(
      updated.error ??
        `Tailscale Serve off command finished, but port ${options.httpsPort} is in state "${updated.portState}".`
    );
  }
  return { changed: true, status: updated };
}

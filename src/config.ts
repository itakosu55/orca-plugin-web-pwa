import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeLanguageSetting, type LanguageSetting } from "./i18n.ts";
import type { AppNameSource } from "./protocol.ts";

export interface PluginSettingsInput {
  appName?: unknown;
  shortName?: unknown;
  themeColor?: unknown;
  backgroundColor?: unknown;
  httpsPort?: unknown;
  proxyPort?: unknown;
  upstreamPort?: unknown;
  autoManageTailscaleServe?: unknown;
  customIconPath?: unknown;
  language?: unknown;
  orcaCliCommand?: unknown;
  tailscaleCommand?: unknown;
}

export interface ResolvedPluginConfig {
  configuredAppName: string;
  configuredShortName: string;
  themeColor: string;
  backgroundColor: string;
  httpsPort: number;
  proxyPort: number;
  upstreamPort: number;
  autoManageTailscaleServe: boolean;
  customIconPath: string | null;
  language: LanguageSetting;
  orcaCliCommand: string;
  tailscaleCommand: string;
  configError: string | null;
}

export interface ResolveConfigOptions {
  homeDir?: string;
  osHostname?: string;
}

const DEFAULT_THEME_COLOR = "#0B1120";
const DEFAULT_BACKGROUND_COLOR = "#0B1120";
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_CUSTOM_ICON_BYTES = 10 * 1024 * 1024;
const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

export function expandHome(rawPath: string, homeDir: string = os.homedir()): string {
  if (rawPath === "~") {
    return homeDir;
  }
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return path.join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

export function resolveDefaultOrcaCliCommand(homeDir: string = os.homedir()): string {
  const linuxShim = path.join(homeDir, ".config", "orca", "linux-orca-cli-shim", "orca");
  try {
    if (fs.existsSync(linuxShim)) {
      return linuxShim;
    }
  } catch {
    // Ignore stat errors and fall back to PATH lookup.
  }
  return "orca";
}

export function resolveDefaultTailscaleCommand(): string {
  const candidates = ["/usr/bin/tailscale", "/usr/local/bin/tailscale", "/opt/homebrew/bin/tailscale"];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    } catch {
      // Ignore stat errors.
    }
  }
  return "tailscale";
}

function asTrimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function normalizePort(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  fieldName: string,
  errors: string[]
): number {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }
  let parsed: number | null = null;
  if (typeof value === "number" && Number.isInteger(value)) {
    parsed = value;
  } else if (typeof value === "string" && value.trim().length > 0) {
    const num = Number(value.trim());
    if (Number.isInteger(num)) {
      parsed = num;
    }
  }
  if (parsed === null || parsed < min || parsed > max) {
    errors.push(`${fieldName}: expected integer between ${min} and ${max}; using ${fallback}`);
    return fallback;
  }
  return parsed;
}

function normalizeHexColor(
  value: unknown,
  fallback: string,
  fieldName: string,
  errors: string[]
): string {
  const trimmed = asTrimmedString(value);
  if (trimmed.length === 0) {
    return fallback;
  }
  if (!HEX_COLOR_RE.test(trimmed)) {
    errors.push(`${fieldName}: invalid hex color "${trimmed}"; using ${fallback}`);
    return fallback;
  }
  return trimmed;
}

function isValidPngFile(filePath: string): { valid: boolean; reason?: string } {
  let fd: number | null = null;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return { valid: false, reason: "path is not a regular file" };
    }
    if (stat.size < 8 || stat.size > MAX_CUSTOM_ICON_BYTES) {
      return { valid: false, reason: `file size must be between 8 bytes and 10 MiB` };
    }
    fd = fs.openSync(filePath, "r");
    const header = Buffer.alloc(8);
    const bytesRead = fs.readSync(fd, header, 0, 8, 0);
    if (bytesRead < 8 || !header.equals(PNG_SIGNATURE)) {
      return { valid: false, reason: "file does not have a valid PNG header" };
    }
    return { valid: true };
  } catch (err) {
    return { valid: false, reason: err instanceof Error ? err.message : String(err) };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function validateCustomIconPath(
  rawValue: unknown,
  homeDir: string,
  errors: string[]
): string | null {
  const trimmed = asTrimmedString(rawValue);
  if (trimmed.length === 0) {
    return null;
  }
  const resolved = path.resolve(expandHome(trimmed, homeDir));
  const check = isValidPngFile(resolved);
  if (!check.valid) {
    errors.push(`customIconPath (${resolved}): ${check.reason ?? "invalid PNG"}`);
    return null;
  }
  return resolved;
}

export function resolveConfigFromSettings(
  rawSettings: PluginSettingsInput = {},
  options: ResolveConfigOptions = {}
): ResolvedPluginConfig {
  const homeDir = options.homeDir ?? os.homedir();
  const errors: string[] = [];

  const configuredAppName = asTrimmedString(rawSettings.appName);
  const configuredShortName = asTrimmedString(rawSettings.shortName);
  const themeColor = normalizeHexColor(
    rawSettings.themeColor,
    DEFAULT_THEME_COLOR,
    "themeColor",
    errors
  );
  const backgroundColor = normalizeHexColor(
    rawSettings.backgroundColor,
    DEFAULT_BACKGROUND_COLOR,
    "backgroundColor",
    errors
  );

  const httpsPort = normalizePort(rawSettings.httpsPort, 443, 1, 65535, "httpsPort", errors);
  const proxyPort = normalizePort(rawSettings.proxyPort, 6769, 1024, 65535, "proxyPort", errors);
  const upstreamPort = normalizePort(
    rawSettings.upstreamPort,
    6768,
    1,
    65535,
    "upstreamPort",
    errors
  );

  if (proxyPort === upstreamPort) {
    errors.push(
      `proxyPort (${proxyPort}) cannot match upstreamPort (${upstreamPort}); using 6769 for proxyPort`
    );
  }
  const safeProxyPort = proxyPort === upstreamPort ? (upstreamPort === 6769 ? 6770 : 6769) : proxyPort;

  const autoManageTailscaleServe = asBoolean(rawSettings.autoManageTailscaleServe, false);
  const customIconPath = validateCustomIconPath(rawSettings.customIconPath, homeDir, errors);
  const language = normalizeLanguageSetting(rawSettings.language);

  const rawOrcaCli = asTrimmedString(rawSettings.orcaCliCommand);
  const orcaCliCommand =
    rawOrcaCli.length > 0 ? expandHome(rawOrcaCli, homeDir) : resolveDefaultOrcaCliCommand(homeDir);

  const rawTailscale = asTrimmedString(rawSettings.tailscaleCommand);
  const tailscaleCommand =
    rawTailscale.length > 0 ? expandHome(rawTailscale, homeDir) : resolveDefaultTailscaleCommand();

  return {
    configuredAppName,
    configuredShortName,
    themeColor,
    backgroundColor,
    httpsPort,
    proxyPort: safeProxyPort,
    upstreamPort,
    autoManageTailscaleServe,
    customIconPath,
    language,
    orcaCliCommand,
    tailscaleCommand,
    configError: errors.length > 0 ? errors.join("; ") : null
  };
}

export interface ResolvedAppIdentity {
  appName: string;
  shortName: string;
  appNameSource: AppNameSource;
}

export function resolveAppIdentity(input: {
  configuredAppName: string;
  configuredShortName: string;
  tailscaleHostName: string | null;
  osHostname?: string;
}): ResolvedAppIdentity {
  const custom = input.configuredAppName.trim();
  const tsHost = (input.tailscaleHostName ?? "").trim();
  const osHost = (input.osHostname ?? os.hostname()).trim();

  let appName: string;
  let appNameSource: AppNameSource;

  if (custom.length > 0) {
    appName = custom;
    appNameSource = "custom";
  } else if (tsHost.length > 0) {
    appName = tsHost;
    appNameSource = "tailscale";
  } else {
    appName = osHost.length > 0 ? osHost : "orca-web";
    appNameSource = "hostname";
  }

  const customShort = input.configuredShortName.trim();
  const shortName = customShort.length > 0 ? customShort : appName;

  return {
    appName,
    shortName,
    appNameSource
  };
}

export interface PublicUrls {
  publicOrigin: string | null;
  publicUrl: string | null;
  publicWebUrl: string | null;
  wssAddress: string | null;
}

export function buildPublicUrls(dnsName: string | null, httpsPort: number): PublicUrls {
  const cleanDns = (dnsName ?? "").trim().replace(/\.+$/, "");
  if (cleanDns.length === 0) {
    return {
      publicOrigin: null,
      publicUrl: null,
      publicWebUrl: null,
      wssAddress: null
    };
  }
  const suffix = httpsPort === 443 ? "" : `:${httpsPort}`;
  const publicOrigin = `https://${cleanDns}${suffix}`;
  return {
    publicOrigin,
    publicUrl: `${publicOrigin}/`,
    publicWebUrl: `${publicOrigin}/web-index.html`,
    wssAddress: `wss://${cleanDns}${suffix}`
  };
}

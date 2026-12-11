import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeLanguageSetting, type LanguageSetting } from "./i18n.ts";
import { decodePngRgba, readPngDimensions } from "./png.ts";
import type { AppNameSource, IconSource } from "./protocol.ts";

export interface PluginSettingsInput {
  appName?: unknown;
  shortName?: unknown;
  themeColor?: unknown;
  backgroundColor?: unknown;
  httpsPort?: unknown;
  proxyPort?: unknown;
  upstreamPort?: unknown;
  autoManageTailscaleServe?: unknown;
  useLocalOrcaIcon?: unknown;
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
  useLocalOrcaIcon: boolean;
  customIconPath: string | null;
  localOrcaIconPath: string | null;
  iconSource: IconSource;
  activeIconPath: string | null;
  language: LanguageSetting;
  orcaCliCommand: string;
  tailscaleCommand: string;
  configError: string | null;
}

export interface ResolveOrcaCliOptions {
  homeDir?: string;
  platform?: string;
  env?: Record<string, string | undefined>;
  resourcesPath?: string;
  execPath?: string;
  existsSync?: (p: string) => boolean;
}

export interface ResolveConfigOptions {
  homeDir?: string;
  osHostname?: string;
  platform?: string;
  env?: Record<string, string | undefined>;
  resourcesPath?: string;
  execPath?: string;
  existsSync?: (p: string) => boolean;
  localOrcaIconCandidates?: readonly string[];
}

const DEFAULT_THEME_COLOR = "#0B1120";
const DEFAULT_BACKGROUND_COLOR = "#0B1120";
const MAX_CUSTOM_ICON_BYTES = 10 * 1024 * 1024;
const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

export function getEnvValue(
  env: Record<string, string | undefined>,
  name: string,
  platform: string
): string | undefined {
  const direct = env[name];
  if (typeof direct === "string") {
    return direct;
  }
  if (platform !== "win32") {
    return undefined;
  }
  const upper = name.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === "string" && k.toUpperCase() === upper) {
      return v;
    }
  }
  return undefined;
}

export function isRegularFileSync(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function resolveEffectiveResourcesPath(options: {
  platform: string;
  resourcesPath?: string;
  execPath?: string;
}): string | null {
  const pathImpl = options.platform === "win32" ? path.win32 : path.posix;
  const samePlatform = options.platform === process.platform;
  const explicitResources =
    options.resourcesPath !== undefined
      ? options.resourcesPath.trim()
      : samePlatform && options.execPath === undefined
        ? (process.resourcesPath ?? "").trim()
        : "";
  if (explicitResources.length > 0) {
    return explicitResources;
  }
  const execPath =
    options.execPath !== undefined
      ? options.execPath.trim()
      : samePlatform
        ? process.execPath.trim()
        : "";
  if (execPath.length === 0) {
    return null;
  }
  const execDir = pathImpl.dirname(execPath);
  return options.platform === "darwin"
    ? pathImpl.resolve(execDir, "..", "Resources")
    : pathImpl.join(execDir, "resources");
}

export function expandHome(rawPath: string, homeDir: string = os.homedir()): string {
  if (rawPath === "~") {
    return homeDir;
  }
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return path.join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

export function resolveDefaultOrcaCliCommand(
  homeDirOrOptions: string | ResolveOrcaCliOptions = {}
): string {
  const options: ResolveOrcaCliOptions =
    typeof homeDirOrOptions === "string" ? { homeDir: homeDirOrOptions } : homeDirOrOptions;
  const platform = options.platform ?? process.platform;
  const pathImpl = platform === "win32" ? path.win32 : path.posix;
  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;
  const exists = options.existsSync ?? isRegularFileSync;

  const envCli = (getEnvValue(env, "ORCA_CLI_COMMAND", platform) ?? "").trim();
  if (envCli.length > 0) {
    const looksLikePath =
      envCli.includes("/") || envCli.includes("\\") || pathImpl.isAbsolute(envCli);
    if (!looksLikePath || exists(envCli)) {
      return envCli;
    }
  }

  const resourcesPath = resolveEffectiveResourcesPath({
    platform,
    resourcesPath: options.resourcesPath,
    execPath: options.execPath
  });
  const userDataPath = (getEnvValue(env, "ORCA_USER_DATA_PATH", platform) ?? "").trim();
  const candidates: string[] = [];

  if (platform === "win32") {
    if (resourcesPath) {
      candidates.push(
        pathImpl.join(resourcesPath, "bin", "orca.exe"),
        pathImpl.join(resourcesPath, "bin", "orca.cmd")
      );
    }
    if (userDataPath) {
      candidates.push(
        pathImpl.join(userDataPath, "cli", "bin", "orca.cmd"),
        pathImpl.join(userDataPath, "cli", "bin", "orca-dev.cmd")
      );
    }
    const localAppData = (
      getEnvValue(env, "LOCALAPPDATA", platform) ?? pathImpl.join(homeDir, "AppData", "Local")
    ).trim();
    const bases = [
      localAppData,
      getEnvValue(env, "ProgramFiles", platform),
      getEnvValue(env, "ProgramFiles(x86)", platform)
    ].filter((v): v is string => typeof v === "string" && v.trim().length > 0);
    for (const base of bases) {
      for (const sub of [
        ["Programs", "Orca"],
        ["Orca"],
        ["Programs", "Orca IDE"],
        ["Orca IDE"]
      ]) {
        candidates.push(pathImpl.join(base, ...sub, "resources", "bin", "orca.exe"));
      }
    }
    if (localAppData) {
      candidates.push(
        pathImpl.join(localAppData, "Programs", "Orca", "bin", "orca.cmd"),
        pathImpl.join(localAppData, "Programs", "Orca Dev", "bin", "orca-dev.cmd")
      );
    }
  } else if (platform === "darwin") {
    if (resourcesPath) {
      candidates.push(pathImpl.join(resourcesPath, "bin", "orca"));
    }
    candidates.push(
      "/Applications/Orca.app/Contents/Resources/bin/orca",
      pathImpl.join(homeDir, "Applications", "Orca.app", "Contents", "Resources", "bin", "orca"),
      "/Applications/Orca IDE.app/Contents/Resources/bin/orca",
      "/usr/local/bin/orca"
    );
  } else {
    if (userDataPath) {
      candidates.push(pathImpl.join(userDataPath, "linux-orca-cli-shim", "orca"));
    }
    candidates.push(pathImpl.join(homeDir, ".config", "orca", "linux-orca-cli-shim", "orca"));
    if (resourcesPath) {
      candidates.push(
        pathImpl.join(resourcesPath, "bin", "orca-ide"),
        pathImpl.join(resourcesPath, "bin", "orca")
      );
    }
    candidates.push(
      pathImpl.join(homeDir, ".local", "bin", "orca-ide"),
      pathImpl.join(homeDir, ".local", "bin", "orca")
    );
  }

  for (const candidate of uniqueNonEmptyPaths(candidates, pathImpl)) {
    if (exists(candidate)) {
      return candidate;
    }
  }
  return "orca";
}

export function resolveDefaultTailscaleCommand(options: {
  platform?: string;
  env?: Record<string, string | undefined>;
  existsSync?: (p: string) => boolean;
} = {}): string {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const exists = options.existsSync ?? isRegularFileSync;

  const candidates =
    platform === "win32"
      ? [
          path.win32.join(
            (getEnvValue(env, "ProgramFiles", platform) ?? "C:\\Program Files").trim(),
            "Tailscale",
            "tailscale.exe"
          ),
          path.win32.join(
            (getEnvValue(env, "ProgramFiles(x86)", platform) ?? "C:\\Program Files (x86)").trim(),
            "Tailscale",
            "tailscale.exe"
          )
        ]
      : ["/usr/bin/tailscale", "/usr/local/bin/tailscale", "/opt/homebrew/bin/tailscale"];

  for (const candidate of candidates) {
    if (exists(candidate)) {
      return candidate;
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
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return { valid: false, reason: "path is not a regular file" };
    }
    if (stat.size < 33 || stat.size > MAX_CUSTOM_ICON_BYTES) {
      return { valid: false, reason: "file size must be between 33 bytes and 10 MiB" };
    }
    const buf = fs.readFileSync(filePath);
    if (readPngDimensions(buf) === null) {
      return { valid: false, reason: "file does not have a valid PNG header" };
    }
    decodePngRgba(buf);
    return { valid: true };
  } catch (err) {
    return { valid: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

function uniqueNonEmptyPaths(
  paths: readonly string[],
  pathImpl: typeof path.posix | typeof path.win32 = path
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of paths) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const normalized = pathImpl.resolve(trimmed);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

export function getLocalOrcaIconCandidates(options: {
  platform?: string;
  env?: Record<string, string | undefined>;
  homeDir?: string;
  resourcesPath?: string;
  execPath?: string;
} = {}): string[] {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const pathImpl = platform === "win32" ? path.win32 : path.posix;
  const homeDir = options.homeDir ?? os.homedir();
  const resourcesPath = resolveEffectiveResourcesPath({
    platform,
    resourcesPath: options.resourcesPath,
    execPath: options.execPath
  });
  const candidates: string[] = [];

  if (platform === "linux") {
    const rawHome = env.XDG_DATA_HOME?.trim() ?? "";
    const xdgDataHome =
      rawHome.length > 0 && pathImpl.isAbsolute(rawHome)
        ? rawHome
        : pathImpl.join(homeDir, ".local", "share");
    const rawDataDirs = env.XDG_DATA_DIRS?.trim() || "/usr/local/share:/usr/share";
    const xdgDirs = rawDataDirs
      .split(pathImpl.delimiter)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0 && pathImpl.isAbsolute(entry));
    const dataDirs = [xdgDataHome, ...xdgDirs, "/usr/share", "/usr/local/share"];

    const sizeDirs = ["512x512", "256x256", "128x128"];
    for (const sizeDir of sizeDirs) {
      for (const baseDir of dataDirs) {
        candidates.push(pathImpl.join(baseDir, "icons", "hicolor", sizeDir, "apps", "orca-ide.png"));
      }
    }
    for (const baseDir of dataDirs) {
      candidates.push(pathImpl.join(baseDir, "pixmaps", "orca-ide.png"));
    }
    if (resourcesPath) {
      candidates.push(
        pathImpl.join(resourcesPath, "app.asar.unpacked", "resources", "app-icons", "orca-blue.png"),
        pathImpl.join(resourcesPath, "app.asar.unpacked", "resources", "icon.png")
      );
    }
  } else if (platform === "darwin") {
    if (resourcesPath) {
      candidates.push(
        pathImpl.join(resourcesPath, "orca-ide.png"),
        pathImpl.join(resourcesPath, "icon.png"),
        pathImpl.join(resourcesPath, "app.asar.unpacked", "resources", "app-icons", "orca-blue.png"),
        pathImpl.join(resourcesPath, "app.asar.unpacked", "resources", "icon.png")
      );
    }
    candidates.push(
      "/Applications/Orca.app/Contents/Resources/orca-ide.png",
      "/Applications/Orca.app/Contents/Resources/icon.png",
      "/Applications/Orca.app/Contents/Resources/app.asar.unpacked/resources/app-icons/orca-blue.png",
      "/Applications/Orca.app/Contents/Resources/app.asar.unpacked/resources/icon.png",
      pathImpl.join(homeDir, "Applications", "Orca.app", "Contents", "Resources", "orca-ide.png"),
      pathImpl.join(homeDir, "Applications", "Orca.app", "Contents", "Resources", "icon.png"),
      "/Applications/Orca IDE.app/Contents/Resources/orca-ide.png",
      "/Applications/Orca IDE.app/Contents/Resources/icon.png"
    );
  } else if (platform === "win32") {
    if (resourcesPath) {
      candidates.push(
        pathImpl.join(resourcesPath, "app.asar.unpacked", "resources", "app-icons", "orca-blue.png"),
        pathImpl.join(resourcesPath, "app.asar.unpacked", "resources", "icon.png"),
        pathImpl.join(resourcesPath, "orca-ide.png"),
        pathImpl.join(resourcesPath, "icon.png"),
        pathImpl.join(resourcesPath, "app.png")
      );
    }
    const bases = [
      getEnvValue(env, "LOCALAPPDATA", platform),
      getEnvValue(env, "ProgramFiles", platform),
      getEnvValue(env, "ProgramFiles(x86)", platform)
    ].filter((v): v is string => typeof v === "string" && v.trim().length > 0);
    const subDirs = [
      ["Programs", "Orca"],
      ["Orca"],
      ["Programs", "Orca IDE"],
      ["Orca IDE"]
    ];
    const relFiles = [
      ["resources", "app.asar.unpacked", "resources", "app-icons", "orca-blue.png"],
      ["resources", "app.asar.unpacked", "resources", "icon.png"],
      ["resources", "orca-ide.png"],
      ["resources", "icon.png"],
      ["resources", "app.png"],
      ["orca-ide.png"],
      ["icon.png"]
    ];
    for (const base of bases) {
      for (const sub of subDirs) {
        for (const rel of relFiles) {
          candidates.push(pathImpl.join(base, ...sub, ...rel));
        }
      }
    }
  }

  return uniqueNonEmptyPaths(candidates, pathImpl);
}

export function detectLocalOrcaIcon(options: {
  platform?: string;
  env?: Record<string, string | undefined>;
  homeDir?: string;
  resourcesPath?: string;
  execPath?: string;
  candidatePaths?: readonly string[];
} = {}): string | null {
  const candidates = options.candidatePaths ?? getLocalOrcaIconCandidates(options);
  for (const candidate of candidates) {
    if (isValidPngFile(candidate).valid) {
      return candidate;
    }
  }
  return null;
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
  const useLocalOrcaIcon = asBoolean(rawSettings.useLocalOrcaIcon, true);
  const customIconPath = validateCustomIconPath(rawSettings.customIconPath, homeDir, errors);
  const localOrcaIconPath = useLocalOrcaIcon
    ? detectLocalOrcaIcon({
        platform: options.platform,
        env: options.env,
        homeDir,
        resourcesPath: options.resourcesPath,
        execPath: options.execPath,
        candidatePaths: options.localOrcaIconCandidates
      })
    : null;
  const iconSource: IconSource = customIconPath
    ? "custom"
    : localOrcaIconPath
      ? "local_orca"
      : "bundled";
  const activeIconPath = customIconPath ?? localOrcaIconPath;
  const language = normalizeLanguageSetting(rawSettings.language);

  const rawOrcaCli = asTrimmedString(rawSettings.orcaCliCommand);
  const orcaCliCommand =
    rawOrcaCli.length > 0
      ? expandHome(rawOrcaCli, homeDir)
      : resolveDefaultOrcaCliCommand({
          homeDir,
          platform: options.platform,
          env: options.env,
          resourcesPath: options.resourcesPath,
          execPath: options.execPath,
          existsSync: options.existsSync
        });

  const rawTailscale = asTrimmedString(rawSettings.tailscaleCommand);
  const tailscaleCommand =
    rawTailscale.length > 0
      ? expandHome(rawTailscale, homeDir)
      : resolveDefaultTailscaleCommand({
          platform: options.platform,
          env: options.env,
          existsSync: options.existsSync
        });

  return {
    configuredAppName,
    configuredShortName,
    themeColor,
    backgroundColor,
    httpsPort,
    proxyPort: safeProxyPort,
    upstreamPort,
    autoManageTailscaleServe,
    useLocalOrcaIcon,
    customIconPath,
    localOrcaIconPath,
    iconSource,
    activeIconPath,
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

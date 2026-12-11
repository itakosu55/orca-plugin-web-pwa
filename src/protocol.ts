import type { LanguageSetting, SupportedLocale } from "./i18n.ts";

export type AppNameSource = "custom" | "tailscale" | "hostname";

export type IconSource = "custom" | "local_orca" | "bundled";

export type ServePortState =
  | "serving_this_proxy"
  | "not_configured"
  | "conflict"
  | "unavailable";

export interface ServedPortSummary {
  port: number;
  target: string;
}

export interface TailscaleServeStatus {
  available: boolean;
  cliPath: string;
  tailscaleRunning: boolean;
  backendState: string | null;
  hostName: string | null;
  dnsName: string | null;
  portState: ServePortState;
  httpsPort: number;
  expectedTarget: string;
  existingTarget: string | null;
  conflictMessage: string | null;
  error: string | null;
  otherServedPorts: ServedPortSummary[];
}

export interface UpstreamHealthStatus {
  reachable: boolean;
  url: string;
  statusCode: number | null;
  error: string | null;
  checkedAtMs: number;
}

export interface ProxyStatusInfo {
  running: boolean;
  bindHost: "127.0.0.1";
  proxyPort: number;
  upstreamPort: number;
  localUrl: string;
  error: string | null;
}

export interface PairingLinkResult {
  webClientUrl: string;
  pairingUrl: string;
  endpoint: string;
  deviceId: string | null;
  generatedAtMs: number;
}

export interface PluginStatusSnapshot {
  language: LanguageSetting;
  locale: SupportedLocale;
  appName: string;
  shortName: string;
  appNameSource: AppNameSource;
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
  publicOrigin: string | null;
  publicUrl: string | null;
  publicWebUrl: string | null;
  wssAddress: string | null;
  orcaCliCommand: string;
  tailscaleCommand: string;
  proxy: ProxyStatusInfo;
  upstream: UpstreamHealthStatus;
  tailscale: TailscaleServeStatus;
  configError: string | null;
  actionMessage: string | null;
  actionError: string | null;
  updatedAtMs: number;
}

declare module "orca" {
  interface PluginRequests {
    status: { input: { uiLocale?: string } | null | undefined; output: PluginStatusSnapshot };
    refresh: { input: { uiLocale?: string } | null | undefined; output: PluginStatusSnapshot };
    enableServe: { input: { uiLocale?: string } | null | undefined; output: PluginStatusSnapshot };
    disableServe: { input: { uiLocale?: string } | null | undefined; output: PluginStatusSnapshot };
    generatePairingLink: {
      input: { uiLocale?: string } | null | undefined;
      output: PairingLinkResult;
    };
  }
  interface PluginPanelEvents {
    "status.changed": PluginStatusSnapshot;
  }
}

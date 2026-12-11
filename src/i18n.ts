import type { AppNameSource, IconSource, PluginStatusSnapshot, ServePortState } from "./protocol.ts";

export type SupportedLocale = "en" | "ja";
export type LanguageSetting = "auto" | SupportedLocale;

export const UI_LOCALE_STORAGE_KEY = "uiLocale";

export function normalizeLanguageSetting(value: unknown): LanguageSetting {
  if (typeof value !== "string") {
    return "auto";
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === "en" || normalized === "ja" || normalized === "auto") {
    return normalized;
  }
  return "auto";
}

export function normalizeLocaleTag(raw: unknown): SupportedLocale | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (/^ja(?:$|[-_.@])/i.test(trimmed)) {
    return "ja";
  }
  return "en";
}

export function resolveLocaleFromEnv(
  env: Record<string, string | undefined> = process.env
): SupportedLocale {
  const candidates = [env.LC_ALL, env.LC_MESSAGES, env.LANG];
  for (const candidate of candidates) {
    const normalized = normalizeLocaleTag(candidate);
    if (normalized) {
      return normalized;
    }
  }
  return "en";
}

export function resolveLocale(
  languageSetting: unknown,
  options: {
    uiLocale?: unknown;
    env?: Record<string, string | undefined>;
  } = {}
): SupportedLocale {
  const setting = normalizeLanguageSetting(languageSetting);
  if (setting === "en" || setting === "ja") {
    return setting;
  }
  const ui = normalizeLocaleTag(options.uiLocale);
  if (ui) {
    return ui;
  }
  if (options.env) {
    return resolveLocaleFromEnv(options.env);
  }
  return "en";
}

export interface Messages {
  pluginName: string;
  loadingStatusLabel: string;
  connectingWorker: string;
  refreshLabel: string;
  refreshTooltip: string;
  workerRequestFailed: string;
  configurationWarning: string;
  proxyErrorTitle: string;
  portConflictTitle: string;
  tailscaleErrorTitle: string;
  actionSuccessTitle: string;
  actionErrorTitle: string;

  badgeServing: string;
  badgeProxyOnly: string;
  badgeConflict: string;
  badgeStopped: string;

  identityCardTitle: string;
  identityCardDesc: string;
  labelAppName: string;
  labelShortName: string;
  labelPwaIcon: string;
  labelPublicUrl: string;
  labelWssAddress: string;
  labelNotReady: string;
  sourceCustom: string;
  sourceTailscale: string;
  sourceHostname: string;
  iconSourceCustom: string;
  iconSourceLocalOrca: string;
  iconSourceBundled: string;
  appNameWithSource: (name: string, sourceLabel: string) => string;
  openPublicUrl: string;

  serviceCardTitle: string;
  serviceCardDesc: string;
  serviceKeyValueLabel: string;
  labelProxy: string;
  labelUpstream: string;
  labelTailscale: string;
  labelServe: string;
  proxyRunningValue: (port: number) => string;
  proxyStoppedValue: (port: number) => string;
  upstreamReachableValue: (port: number) => string;
  upstreamUnreachableValue: (port: number) => string;
  tailscaleRunningValue: (dnsName: string) => string;
  tailscaleStoppedValue: (state: string) => string;
  tailscaleUnavailableValue: string;
  serveActiveValue: (httpsPort: number, proxyPort: number) => string;
  serveNotConfiguredValue: (httpsPort: number) => string;
  serveConflictValue: (httpsPort: number, target: string) => string;
  serveUnavailableValue: string;
  enableServe: string;
  disableServe: string;

  pairingCardTitle: string;
  pairingCardDesc: string;
  generatePairingLink: string;
  clearPairingLink: string;
  openPairingLink: string;
  pairingLinkCodeLabel: string;
  pairingMemoryOnlyNote: string;
  pairingEndpointLabel: string;

  installGuideTitle: string;
  installGuideMarkdown: (appName: string, publicWebUrl: string | null) => string;

  diagnosticsTitle: string;
  diagnosticsLabel: string;
  labelHttpsPort: string;
  labelProxyPort: string;
  labelUpstreamPort: string;
  labelAutoManageServe: string;
  labelUseLocalOrcaIcon: string;
  labelThemeColor: string;
  labelBackgroundColor: string;
  labelCustomIcon: string;
  labelOrcaCli: string;
  labelTailscaleCli: string;
  valueEnabled: string;
  valueDisabled: string;
  valueBuiltinIcons: string;
  otherServePortsTitle: string;
  colPort: string;
  colTarget: string;

  statusBarServing: (port: number) => string;
  statusBarLocalOnly: (port: number) => string;
  statusBarConflict: (port: number) => string;
  statusBarError: string;
  statusBarTooltip: (opts: {
    appName: string;
    proxyRunning: boolean;
    proxyPort: number;
    upstreamReachable: boolean;
    serveState: ServePortState;
    httpsPort: number;
    publicWebUrl: string | null;
    error: string | null;
  }) => string;

  commandStatusSummary: (snap: PluginStatusSnapshot) => string;
  actionServeEnabled: (httpsPort: number, proxyPort: number) => string;
  actionServeAlreadyEnabled: (httpsPort: number, proxyPort: number) => string;
  actionServeDisabled: (httpsPort: number) => string;
  actionServeAlreadyDisabled: (httpsPort: number) => string;
}

const en: Messages = {
  pluginName: "Web PWA",
  loadingStatusLabel: "Loading Web PWA status",
  connectingWorker: "Connecting to Web PWA worker...",
  refreshLabel: "Refresh",
  refreshTooltip: "Refresh proxy, upstream, and Tailscale Serve status",
  workerRequestFailed: "Worker request failed",
  configurationWarning: "Configuration warning",
  proxyErrorTitle: "Local reverse proxy error",
  portConflictTitle: "Tailscale Serve port conflict",
  tailscaleErrorTitle: "Tailscale error",
  actionSuccessTitle: "Updated",
  actionErrorTitle: "Action failed",

  badgeServing: "HTTPS + PWA Active",
  badgeProxyOnly: "Proxy Only",
  badgeConflict: "Port Conflict",
  badgeStopped: "Stopped",

  identityCardTitle: "PWA Identity & Public URL",
  identityCardDesc:
    "Device-named or custom PWA served over Tailscale HTTPS with live manifest & title injection.",
  labelAppName: "PWA Name",
  labelShortName: "Short Name",
  labelPwaIcon: "PWA Icon",
  labelPublicUrl: "Public URL",
  labelWssAddress: "WSS Endpoint",
  labelNotReady: "Not available yet",
  sourceCustom: "custom",
  sourceTailscale: "Tailscale device name",
  sourceHostname: "OS hostname",
  iconSourceCustom: "Custom icon",
  iconSourceLocalOrca: "Orca official icon (local)",
  iconSourceBundled: "Bundled fallback",
  appNameWithSource: (name, sourceLabel) => `${name} (${sourceLabel})`,
  openPublicUrl: "Open Public URL",

  serviceCardTitle: "Proxy & Tailscale Serve",
  serviceCardDesc:
    "Loopback proxy binds to 127.0.0.1 only; Tailscale Serve forwards tailnet HTTPS/WSS traffic without Funnel.",
  serviceKeyValueLabel: "Service status",
  labelProxy: "Local Proxy",
  labelUpstream: "Orca Web Upstream",
  labelTailscale: "Tailscale Node",
  labelServe: "Tailscale Serve",
  proxyRunningValue: (port) => `Listening on 127.0.0.1:${port}`,
  proxyStoppedValue: (port) => `Stopped (target 127.0.0.1:${port})`,
  upstreamReachableValue: (port) => `Reachable at 127.0.0.1:${port}`,
  upstreamUnreachableValue: (port) => `Unreachable at 127.0.0.1:${port}`,
  tailscaleRunningValue: (dnsName) => `Running (${dnsName})`,
  tailscaleStoppedValue: (state) => `Not running (${state})`,
  tailscaleUnavailableValue: "Tailscale CLI unavailable",
  serveActiveValue: (httpsPort, proxyPort) =>
    `Active: :${httpsPort} -> 127.0.0.1:${proxyPort}`,
  serveNotConfiguredValue: (httpsPort) => `Not configured on :${httpsPort}`,
  serveConflictValue: (httpsPort, target) => `Conflict on :${httpsPort} (${target})`,
  serveUnavailableValue: "Unavailable",
  enableServe: "Enable Tailscale Serve",
  disableServe: "Disable Tailscale Serve",

  pairingCardTitle: "WSS Pairing Link",
  pairingCardDesc:
    "Generate a one-click HTTPS pairing link for this PWA origin. Never saved to logs, storage, or disk.",
  generatePairingLink: "Generate WSS Pairing Link",
  clearPairingLink: "Clear",
  openPairingLink: "Open Pairing URL",
  pairingLinkCodeLabel: "Ephemeral PWA Pairing Link",
  pairingMemoryOnlyNote:
    "Held only in panel memory. Copy or open it on your client device, then press Clear.",
  pairingEndpointLabel: "WSS endpoint",

  installGuideTitle: "PWA Installation Guide",
  installGuideMarkdown: (appName, publicWebUrl) =>
    [
      `1. Open ${publicWebUrl ? `\`${publicWebUrl}\`` : "your Tailscale HTTPS URL"} (or the generated pairing link) on your client device.`,
      "2. Install as a standalone app:",
      "   - **ChromeOS / Desktop Chrome**: Click the **Install** icon in the address bar (or menu **Cast, save, and share -> Install page as app...**).",
      "   - **Android Chrome**: Tap **Menu -> Add to Home screen / Install app**.",
      "   - **iOS / iPadOS Safari**: Tap **Share -> Add to Home Screen**.",
      `3. The installed app displays **${appName}**. If you change \`appName\` or \`shortName\` in Settings later, uninstall and re-install the PWA so the OS updates its launcher name.`
    ].join("\n"),

  diagnosticsTitle: "Configuration & Other Serve Ports",
  diagnosticsLabel: "Resolved settings",
  labelHttpsPort: "HTTPS Port",
  labelProxyPort: "Local Proxy Port",
  labelUpstreamPort: "Upstream Port",
  labelAutoManageServe: "Auto-manage Serve",
  labelUseLocalOrcaIcon: "Local Orca Icon",
  labelThemeColor: "Theme Color",
  labelBackgroundColor: "Background Color",
  labelCustomIcon: "Active Icon Path",
  labelOrcaCli: "Orca CLI",
  labelTailscaleCli: "Tailscale CLI",
  valueEnabled: "Enabled (opt-in)",
  valueDisabled: "Disabled (manual)",
  valueBuiltinIcons: "Built-in icons",
  otherServePortsTitle: "Other Tailscale Serve Rules (Preserved Untouched)",
  colPort: "Port",
  colTarget: "Target",

  statusBarServing: (port) => `PWA :${port}`,
  statusBarLocalOnly: (port) => `PWA local:${port}`,
  statusBarConflict: (port) => `PWA :${port} conflict`,
  statusBarError: "PWA Error",
  statusBarTooltip: (opts) => {
    const lines = [
      `Web PWA — ${opts.appName}`,
      `Proxy: ${opts.proxyRunning ? `127.0.0.1:${opts.proxyPort}` : "stopped"}`,
      `Upstream: ${opts.upstreamReachable ? "reachable" : "unreachable"}`,
      `Serve :${opts.httpsPort}: ${opts.serveState}`
    ];
    if (opts.publicWebUrl) {
      lines.push(`URL: ${opts.publicWebUrl}`);
    }
    if (opts.error) {
      lines.push(`Error: ${opts.error}`);
    }
    return lines.join("\n");
  },

  commandStatusSummary: (snap) =>
    `Web PWA "${snap.appName}": proxy=${snap.proxy.running ? `127.0.0.1:${snap.proxyPort}` : "stopped"}, serve(:${snap.httpsPort})=${snap.tailscale.portState}, url=${snap.publicWebUrl ?? "unavailable"}`,
  actionServeEnabled: (httpsPort, proxyPort) =>
    `Enabled Tailscale Serve on :${httpsPort} -> http://127.0.0.1:${proxyPort}.`,
  actionServeAlreadyEnabled: (httpsPort, proxyPort) =>
    `Tailscale Serve on :${httpsPort} already points to http://127.0.0.1:${proxyPort}.`,
  actionServeDisabled: (httpsPort) =>
    `Disabled Tailscale Serve on :${httpsPort} without touching other ports.`,
  actionServeAlreadyDisabled: (httpsPort) =>
    `Tailscale Serve is not active on :${httpsPort}.`
};

const ja: Messages = {
  pluginName: "Web PWA",
  loadingStatusLabel: "Web PWA の状態を読み込み中",
  connectingWorker: "Web PWA ワーカーに接続しています...",
  refreshLabel: "更新",
  refreshTooltip: "プロキシ・上流 Orca Web・Tailscale Serve の状態を再取得",
  workerRequestFailed: "ワーカー呼び出しに失敗しました",
  configurationWarning: "設定の警告",
  proxyErrorTitle: "ローカルリバースプロキシエラー",
  portConflictTitle: "Tailscale Serve ポート衝突",
  tailscaleErrorTitle: "Tailscale エラー",
  actionSuccessTitle: "完了",
  actionErrorTitle: "操作に失敗しました",

  badgeServing: "HTTPS + PWA 稼働中",
  badgeProxyOnly: "ローカルのみ",
  badgeConflict: "ポート衝突",
  badgeStopped: "停止中",

  identityCardTitle: "PWA 表示名と公開 URL",
  identityCardDesc:
    "デバイス名またはカスタム表示名付きの正規 PWA を Tailscale HTTPS 経由で配信します。",
  labelAppName: "PWA 表示名",
  labelShortName: "短縮名",
  labelPwaIcon: "PWA アイコン",
  labelPublicUrl: "公開 URL",
  labelWssAddress: "WSS エンドポイント",
  labelNotReady: "まだ利用できません",
  sourceCustom: "カスタム名",
  sourceTailscale: "Tailscale デバイス名",
  sourceHostname: "OS ホスト名",
  iconSourceCustom: "カスタムアイコン",
  iconSourceLocalOrca: "Orca 公式アイコン（ローカル自動検出）",
  iconSourceBundled: "同梱フォールバック",
  appNameWithSource: (name, sourceLabel) => `${name} (${sourceLabel})`,
  openPublicUrl: "公開 URL を開く",

  serviceCardTitle: "プロキシと Tailscale Serve",
  serviceCardDesc:
    "プロキシは 127.0.0.1 のみに待受し、Tailscale Serve は Tailnet 閉域限定（Funnel 不使用）で HTTPS/WSS を中継します。",
  serviceKeyValueLabel: "サービス状態",
  labelProxy: "ローカルプロキシ",
  labelUpstream: "上流 Orca Web",
  labelTailscale: "Tailscale ノード",
  labelServe: "Tailscale Serve",
  proxyRunningValue: (port) => `127.0.0.1:${port} で待受中`,
  proxyStoppedValue: (port) => `停止中 (予定 127.0.0.1:${port})`,
  upstreamReachableValue: (port) => `127.0.0.1:${port} に疎通あり`,
  upstreamUnreachableValue: (port) => `127.0.0.1:${port} に接続不可`,
  tailscaleRunningValue: (dnsName) => `稼働中 (${dnsName})`,
  tailscaleStoppedValue: (state) => `停止中 (${state})`,
  tailscaleUnavailableValue: "Tailscale CLI が利用できません",
  serveActiveValue: (httpsPort, proxyPort) =>
    `稼働中: :${httpsPort} -> 127.0.0.1:${proxyPort}`,
  serveNotConfiguredValue: (httpsPort) => `:${httpsPort} は未設定`,
  serveConflictValue: (httpsPort, target) => `:${httpsPort} が衝突中 (${target})`,
  serveUnavailableValue: "利用不可",
  enableServe: "Tailscale Serve を有効化",
  disableServe: "Tailscale Serve を無効化",

  pairingCardTitle: "WSS ペアリングリンク",
  pairingCardDesc:
    "この PWA オリジン向けのワンクリック HTTPS ペアリングリンクを一時発行します（ログ・ストレージ・ディスクには一切保存しません）。",
  generatePairingLink: "WSS ペアリングリンクを発行",
  clearPairingLink: "クリア",
  openPairingLink: "ペアリング URL を開く",
  pairingLinkCodeLabel: "一時 PWA ペアリングリンク",
  pairingMemoryOnlyNote:
    "パネルメモリ上にのみ一時保持されています。端末でコピーまたは開いたあと「クリア」を押してください。",
  pairingEndpointLabel: "WSS エンドポイント",

  installGuideTitle: "PWA インストール手順",
  installGuideMarkdown: (appName, publicWebUrl) =>
    [
      `1. クライアント端末で ${publicWebUrl ? `\`${publicWebUrl}\`` : "Tailscale HTTPS URL"}（または発行したペアリングリンク）を開きます。`,
      "2. スタンドアロンアプリとしてインストールします:",
      "   - **ChromeOS / デスクトップ Chrome**: アドレスバーの **インストール** アイコン（またはメニュー **キャスト、保存、共有 -> ページをアプリとしてインストール**）を選択。",
      "   - **Android Chrome**: メニューから **ホーム画面に追加 / アプリをインストール** を選択。",
      "   - **iOS / iPadOS Safari**: 共有ボタンから **ホーム画面に追加** を選択。",
      `3. インストールされたアプリには **${appName}** と表示されます。後から設定で \`appName\` や \`shortName\` を変更した場合は、端末側の PWA を一度削除して再インストールすると反映されます。`
    ].join("\n"),

  diagnosticsTitle: "設定と他の Serve ポート",
  diagnosticsLabel: "解決済み設定",
  labelHttpsPort: "HTTPS ポート",
  labelProxyPort: "ローカルプロキシポート",
  labelUpstreamPort: "上流ポート",
  labelAutoManageServe: "Serve 自動管理",
  labelUseLocalOrcaIcon: "ローカル Orca アイコン",
  labelThemeColor: "テーマカラー",
  labelBackgroundColor: "背景色",
  labelCustomIcon: "使用中のアイコンパス",
  labelOrcaCli: "Orca CLI",
  labelTailscaleCli: "Tailscale CLI",
  valueEnabled: "有効（オプトイン）",
  valueDisabled: "無効（手動操作）",
  valueBuiltinIcons: "同梱アイコン",
  otherServePortsTitle: "他の Tailscale Serve 設定（変更せず維持）",
  colPort: "ポート",
  colTarget: "転送先",

  statusBarServing: (port) => `PWA :${port}`,
  statusBarLocalOnly: (port) => `PWA ローカル:${port}`,
  statusBarConflict: (port) => `PWA :${port} 衝突`,
  statusBarError: "PWA エラー",
  statusBarTooltip: (opts) => {
    const lines = [
      `Web PWA — ${opts.appName}`,
      `プロキシ: ${opts.proxyRunning ? `127.0.0.1:${opts.proxyPort}` : "停止中"}`,
      `上流: ${opts.upstreamReachable ? "疎通あり" : "接続不可"}`,
      `Serve :${opts.httpsPort}: ${opts.serveState}`
    ];
    if (opts.publicWebUrl) {
      lines.push(`URL: ${opts.publicWebUrl}`);
    }
    if (opts.error) {
      lines.push(`エラー: ${opts.error}`);
    }
    return lines.join("\n");
  },

  commandStatusSummary: (snap) =>
    `Web PWA "${snap.appName}": proxy=${snap.proxy.running ? `127.0.0.1:${snap.proxyPort}` : "stopped"}, serve(:${snap.httpsPort})=${snap.tailscale.portState}, url=${snap.publicWebUrl ?? "unavailable"}`,
  actionServeEnabled: (httpsPort, proxyPort) =>
    `Tailscale Serve (:${httpsPort} -> http://127.0.0.1:${proxyPort}) を有効化しました。`,
  actionServeAlreadyEnabled: (httpsPort, proxyPort) =>
    `Tailscale Serve (:${httpsPort}) は既に http://127.0.0.1:${proxyPort} に設定済みです。`,
  actionServeDisabled: (httpsPort) =>
    `他のポート設定を維持したまま Tailscale Serve (:${httpsPort}) を無効化しました。`,
  actionServeAlreadyDisabled: (httpsPort) =>
    `Tailscale Serve (:${httpsPort}) は現在設定されていません。`
};

export function getMessages(locale: SupportedLocale): Messages {
  return locale === "ja" ? ja : en;
}

export function formatAppNameSource(locale: SupportedLocale, source: AppNameSource): string {
  const m = getMessages(locale);
  switch (source) {
    case "custom":
      return m.sourceCustom;
    case "tailscale":
      return m.sourceTailscale;
    case "hostname":
      return m.sourceHostname;
  }
}

export function formatIconSource(locale: SupportedLocale, source: IconSource): string {
  const m = getMessages(locale);
  switch (source) {
    case "custom":
      return m.iconSourceCustom;
    case "local_orca":
      return m.iconSourceLocalOrca;
    case "bundled":
      return m.iconSourceBundled;
  }
}

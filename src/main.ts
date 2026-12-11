import os from "node:os";
import type { Disposable, OrcaWorkerApi } from "orca/worker";
import {
  buildPublicUrls,
  resolveAppIdentity,
  resolveConfigFromSettings,
  type PluginSettingsInput,
  type ResolvedPluginConfig
} from "./config.ts";
import {
  getMessages,
  normalizeLanguageSetting,
  resolveLocale,
  UI_LOCALE_STORAGE_KEY,
  type SupportedLocale
} from "./i18n.ts";
import { generateWssPairingLink } from "./pairing.ts";
import type {
  PairingLinkResult,
  PluginStatusSnapshot,
  TailscaleServeStatus,
  UpstreamHealthStatus
} from "./protocol.ts";
import { checkUpstreamHealth, PwaReverseProxy } from "./proxy.ts";
import {
  defaultCliRunner,
  disableTailscaleServe,
  enableTailscaleServe,
  queryTailscaleServeStatus,
  type CliRunner
} from "./tailscale.ts";

function extractUiLocaleFromInput(input: unknown): string | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return null;
  }
  const raw = (input as Record<string, unknown>).uiLocale;
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function toStrictJsonValue(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : toStrictJsonValue(item)));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry !== undefined) {
        const sanitized = toStrictJsonValue(entry);
        if (sanitized !== undefined) {
          out[key] = sanitized;
        }
      }
    }
    return out;
  }
  return undefined;
}

export interface WebPwaWorkerOptions {
  cliRunner?: CliRunner;
  upstreamChecker?: (upstreamPort: number) => Promise<UpstreamHealthStatus>;
  now?: () => number;
  osHostname?: string;
  assetsDir?: string;
  pollIntervalMs?: number;
  localOrcaIconCandidates?: readonly string[];
}

export class WebPwaWorkerController {
  private readonly orca: OrcaWorkerApi;
  private readonly disposables: Disposable[] = [];
  private readonly cliRunner: CliRunner;
  private readonly upstreamChecker: (upstreamPort: number) => Promise<UpstreamHealthStatus>;
  private readonly now: () => number;
  private readonly osHostname: string;
  private readonly assetsDir?: string;
  private readonly pollIntervalMs: number;
  private readonly localOrcaIconCandidates?: readonly string[];

  private proxy: PwaReverseProxy | null = null;
  private lastSettings: PluginSettingsInput = {};
  private resolved: ResolvedPluginConfig;
  private managedServe: { httpsPort: number; proxyPort: number } | null = null;
  private tailscaleStatus: TailscaleServeStatus;
  private upstreamStatus: UpstreamHealthStatus;
  private proxyStartError: string | null = null;
  private actionMessage: string | null = null;
  private actionError: string | null = null;
  private syncedUiLocale: string | null = null;
  private statusTicker: ReturnType<typeof setInterval> | null = null;
  private shuttingDown = false;
  private probeGeneration = 0;
  private reloadQueue: Promise<void> = Promise.resolve();

  constructor(orca: OrcaWorkerApi, options: WebPwaWorkerOptions = {}) {
    this.orca = orca;
    this.cliRunner = options.cliRunner ?? defaultCliRunner;
    this.upstreamChecker = options.upstreamChecker ?? ((port) => checkUpstreamHealth(port));
    this.now = options.now ?? (() => Date.now());
    this.osHostname = options.osHostname ?? os.hostname();
    this.assetsDir = options.assetsDir;
    this.pollIntervalMs = options.pollIntervalMs ?? 30_000;
    this.localOrcaIconCandidates = options.localOrcaIconCandidates;

    this.resolved = resolveConfigFromSettings({}, {
      osHostname: this.osHostname,
      localOrcaIconCandidates: this.localOrcaIconCandidates
    });
    this.tailscaleStatus = {
      available: false,
      cliPath: this.resolved.tailscaleCommand,
      tailscaleRunning: false,
      backendState: null,
      hostName: null,
      dnsName: null,
      portState: "unavailable",
      httpsPort: this.resolved.httpsPort,
      expectedTarget: `http://127.0.0.1:${this.resolved.proxyPort}`,
      existingTarget: null,
      conflictMessage: null,
      error: null,
      otherServedPorts: []
    };
    this.upstreamStatus = {
      reachable: false,
      url: `http://127.0.0.1:${this.resolved.upstreamPort}/web-index.html`,
      statusCode: null,
      error: null,
      checkedAtMs: this.now()
    };
  }

  async start(): Promise<void> {
    this.shuttingDown = false;
    await this.loadUiLocaleFromStorage();
    const rawSettings = await this.readSettingsSafe();
    if (rawSettings !== null) {
      this.lastSettings = rawSettings;
      this.resolved = resolveConfigFromSettings(rawSettings, {
        osHostname: this.osHostname,
        localOrcaIconCandidates: this.localOrcaIconCandidates
      });
    }

    await this.refreshProbes();
    await this.ensureProxySynced();

    if (!this.shuttingDown && this.resolved.autoManageTailscaleServe) {
      await this.enableServeInternal(true);
    }

    this.registerHandlers();
    this.startStatusTicker();
    await this.syncStatusBar();
  }

  async stop(): Promise<void> {
    if (this.shuttingDown) {
      return;
    }
    this.shuttingDown = true;
    this.probeGeneration += 1;

    if (this.statusTicker) {
      clearInterval(this.statusTicker);
      this.statusTicker = null;
    }

    while (this.disposables.length > 0) {
      try {
        this.disposables.pop()?.dispose();
      } catch {
        // Ignore disposal errors during shutdown.
      }
    }

    await Promise.race([
      this.reloadQueue,
      new Promise<void>((resolve) => setTimeout(resolve, 800))
    ]);

    const toDisable = this.managedServe;
    this.managedServe = null;
    if (toDisable) {
      try {
        await Promise.race([
          disableTailscaleServe({
            tailscaleCommand: this.resolved.tailscaleCommand,
            httpsPort: toDisable.httpsPort,
            proxyPort: toDisable.proxyPort,
            runner: this.cliRunner
          }),
          new Promise<void>((resolve) => setTimeout(resolve, 1000))
        ]);
      } catch (err) {
        this.safeLog(`Auto-disable Tailscale Serve failed on deactivate: ${String(err)}`);
      }
    }

    if (this.proxy) {
      const active = this.proxy;
      this.proxy = null;
      await Promise.race([
        active.stop().catch((err) => {
          this.safeLog(`Proxy stop error: ${String(err)}`);
        }),
        new Promise<void>((resolve) => setTimeout(resolve, 1000))
      ]);
    }
  }

  private getActiveLocale(): SupportedLocale {
    return resolveLocale(this.resolved.language, {
      uiLocale: this.syncedUiLocale,
      env: process.env
    });
  }

  private safeLog(message: string): void {
    try {
      this.orca.log(message);
    } catch {
      // Ignore logging errors during teardown.
    }
  }

  private async readSettingsSafe(): Promise<PluginSettingsInput | null> {
    if (this.shuttingDown) {
      return null;
    }
    try {
      const res = await this.orca.host.call("settings.get");
      return (res.settings ?? {}) as PluginSettingsInput;
    } catch (err) {
      this.safeLog(`Failed to read settings: ${String(err)}`);
      return null;
    }
  }

  private async loadUiLocaleFromStorage(): Promise<void> {
    try {
      const raw = await this.orca.storage.get(UI_LOCALE_STORAGE_KEY);
      if (typeof raw === "string" && raw.trim().length > 0) {
        this.syncedUiLocale = raw.trim();
      }
    } catch {
      // Ignore storage read errors on startup.
    }
  }

  private async reloadUiLocaleFromStorage(): Promise<void> {
    if (this.shuttingDown) {
      return;
    }
    try {
      const raw = await this.orca.storage.get(UI_LOCALE_STORAGE_KEY);
      const next = typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
      if (next !== this.syncedUiLocale) {
        this.syncedUiLocale = next;
        await this.syncUi();
      }
    } catch {
      // Ignore storage errors during teardown.
    }
  }

  private async acceptUiLocaleFromRequest(input: unknown): Promise<void> {
    const uiLocale = extractUiLocaleFromInput(input);
    if (!uiLocale || uiLocale === this.syncedUiLocale) {
      return;
    }
    this.syncedUiLocale = uiLocale;
    if (!this.shuttingDown) {
      void this.orca.storage.set(UI_LOCALE_STORAGE_KEY, uiLocale).catch(() => {});
      await this.syncStatusBar();
    }
  }

  private resolveIdentity() {
    return resolveAppIdentity({
      configuredAppName: this.resolved.configuredAppName,
      configuredShortName: this.resolved.configuredShortName,
      tailscaleHostName: this.tailscaleStatus.hostName,
      osHostname: this.osHostname
    });
  }

  private async refreshProbes(): Promise<void> {
    const gen = ++this.probeGeneration;
    const targetHttpsPort = this.resolved.httpsPort;
    const targetProxyPort = this.resolved.proxyPort;
    const targetUpstreamPort = this.resolved.upstreamPort;
    const targetTailscaleCommand = this.resolved.tailscaleCommand;

    const [ts, upstream] = await Promise.all([
      queryTailscaleServeStatus({
        tailscaleCommand: targetTailscaleCommand,
        httpsPort: targetHttpsPort,
        proxyPort: targetProxyPort,
        runner: this.cliRunner
      }),
      this.upstreamChecker(targetUpstreamPort)
    ]);

    if (this.shuttingDown || gen !== this.probeGeneration) {
      return;
    }
    this.tailscaleStatus = ts;
    this.upstreamStatus = upstream;
  }

  private async ensureProxySynced(): Promise<void> {
    if (this.shuttingDown) {
      return;
    }
    const identity = this.resolveIdentity();
    const proxyConfig = {
      proxyPort: this.resolved.proxyPort,
      upstreamPort: this.resolved.upstreamPort,
      appName: identity.appName,
      shortName: identity.shortName,
      themeColor: this.resolved.themeColor,
      backgroundColor: this.resolved.backgroundColor,
      customIconPath: this.resolved.customIconPath,
      localOrcaIconPath: this.resolved.localOrcaIconPath,
      iconSource: this.resolved.iconSource
    };

    try {
      if (!this.proxy) {
        this.proxy = new PwaReverseProxy(proxyConfig, {
          assetsDir: this.assetsDir,
          logger: (msg) => this.safeLog(msg)
        });
        await this.proxy.start();
      } else {
        await this.proxy.updateConfig(proxyConfig);
      }
      if (this.shuttingDown) {
        await this.proxy?.stop().catch(() => {});
        this.proxy = null;
        return;
      }
      this.proxyStartError = null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.proxyStartError = msg;
      this.safeLog(`Failed to start/update local PWA proxy: ${msg}`);
    }
  }

  private async disableManagedServeIfMismatch(
    targetHttpsPort: number | null,
    targetProxyPort: number | null
  ): Promise<void> {
    const tracked = this.managedServe;
    if (!tracked) {
      return;
    }
    if (tracked.httpsPort === targetHttpsPort && tracked.proxyPort === targetProxyPort) {
      return;
    }
    try {
      this.probeGeneration += 1;
      await disableTailscaleServe({
        tailscaleCommand: this.resolved.tailscaleCommand,
        httpsPort: tracked.httpsPort,
        proxyPort: tracked.proxyPort,
        runner: this.cliRunner
      });
      this.managedServe = null;
    } catch (err) {
      this.safeLog(`Failed to clean up previous auto-managed Serve on :${tracked.httpsPort}: ${String(err)}`);
    }
  }

  private async enableServeInternal(isAuto: boolean): Promise<string> {
    const locale = this.getActiveLocale();
    const m = getMessages(locale);

    if (
      this.shuttingDown ||
      !this.proxy?.isRunning() ||
      this.proxyStartError ||
      this.proxy.getBoundPort() !== this.resolved.proxyPort
    ) {
      const message =
        this.proxyStartError ??
        `Local proxy is not listening on 127.0.0.1:${this.resolved.proxyPort}; refusing to expose Tailscale Serve.`;
      this.actionMessage = null;
      this.actionError = message;
      this.safeLog(`Tailscale Serve enable skipped: ${message}`);
      return message;
    }

    this.probeGeneration += 1;
    try {
      const res = await enableTailscaleServe({
        tailscaleCommand: this.resolved.tailscaleCommand,
        httpsPort: this.resolved.httpsPort,
        proxyPort: this.resolved.proxyPort,
        runner: this.cliRunner
      });
      this.tailscaleStatus = res.status;
      if (isAuto && res.changed) {
        this.managedServe = {
          httpsPort: this.resolved.httpsPort,
          proxyPort: this.resolved.proxyPort
        };
      }
      this.actionError = null;
      this.actionMessage = res.changed
        ? m.actionServeEnabled(this.resolved.httpsPort, this.resolved.proxyPort)
        : m.actionServeAlreadyEnabled(this.resolved.httpsPort, this.resolved.proxyPort);
      return this.actionMessage;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.actionMessage = null;
      this.actionError = message;
      await this.refreshProbes();
      this.safeLog(`Tailscale Serve enable rejected: ${message}`);
      if (isAuto) {
        void this.orca.host
          .call("notifications.show", {
            title: m.pluginName,
            body: message
          })
          .catch(() => {});
      }
      return message;
    }
  }

  private async disableServeInternal(): Promise<string> {
    const locale = this.getActiveLocale();
    const m = getMessages(locale);
    this.probeGeneration += 1;
    try {
      const res = await disableTailscaleServe({
        tailscaleCommand: this.resolved.tailscaleCommand,
        httpsPort: this.resolved.httpsPort,
        proxyPort: this.resolved.proxyPort,
        runner: this.cliRunner
      });
      this.tailscaleStatus = res.status;
      if (
        this.managedServe &&
        this.managedServe.httpsPort === this.resolved.httpsPort &&
        this.managedServe.proxyPort === this.resolved.proxyPort
      ) {
        this.managedServe = null;
      }
      this.actionError = null;
      this.actionMessage = res.changed
        ? m.actionServeDisabled(this.resolved.httpsPort)
        : m.actionServeAlreadyDisabled(this.resolved.httpsPort);
      return this.actionMessage;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.actionMessage = null;
      this.actionError = message;
      await this.refreshProbes();
      this.safeLog(`Tailscale Serve disable rejected: ${message}`);
      return message;
    }
  }

  private enqueueOperation<T>(op: () => Promise<T>): Promise<T> {
    const run = this.reloadQueue.then(op);
    this.reloadQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private enqueueReload(options: { refreshProbes?: boolean } = {}): Promise<void> {
    return this.enqueueOperation(async () => {
      if (this.shuttingDown) {
        return;
      }
      const prevAutoManage = this.resolved.autoManageTailscaleServe;
      const prevHttpsPort = this.resolved.httpsPort;
      const prevProxyPort = this.resolved.proxyPort;
      const rawSettings = await this.readSettingsSafe();
      if (this.shuttingDown) {
        return;
      }
      if (rawSettings !== null) {
        this.lastSettings = rawSettings;
        this.resolved = resolveConfigFromSettings(rawSettings, {
          osHostname: this.osHostname,
          localOrcaIconCandidates: this.localOrcaIconCandidates
        });
      }

      const portsChanged =
        this.resolved.httpsPort !== prevHttpsPort || this.resolved.proxyPort !== prevProxyPort;

      if (!this.resolved.autoManageTailscaleServe) {
        await this.disableManagedServeIfMismatch(null, null);
      } else if (portsChanged) {
        await this.disableManagedServeIfMismatch(
          this.resolved.httpsPort,
          this.resolved.proxyPort
        );
      }

      if (this.shuttingDown) {
        return;
      }

      await this.ensureProxySynced();
      if (this.shuttingDown) {
        return;
      }

      const proxyBoundExpectedPort =
        this.proxy?.isRunning() &&
        !this.proxyStartError &&
        this.proxy.getBoundPort() === this.resolved.proxyPort;

      if (options.refreshProbes || portsChanged || !this.tailscaleStatus.available) {
        await this.refreshProbes();
      }
      if (this.shuttingDown) {
        return;
      }

      if (
        this.resolved.autoManageTailscaleServe &&
        proxyBoundExpectedPort &&
        (!prevAutoManage || portsChanged || this.tailscaleStatus.portState === "not_configured")
      ) {
        await this.enableServeInternal(true);
      }

      await this.syncUi();
    }).catch((err) => {
      this.safeLog(`Reload error: ${String(err)}`);
    });
  }

  private registerHandlers(): void {
    if (typeof this.orca.settings?.onDidChange === "function") {
      this.disposables.push(
        this.orca.settings.onDidChange((change) => {
          if (change.key === "language") {
            void this.readSettingsSafe().then(async (raw) => {
              if (raw === null || this.shuttingDown) {
                return;
              }
              this.lastSettings = raw;
              this.resolved = {
                ...this.resolved,
                language: normalizeLanguageSetting(raw.language)
              };
              await this.syncUi();
            });
            return;
          }
          void this.enqueueReload({ refreshProbes: true });
        })
      );
    }

    if (typeof this.orca.storage?.onDidChange === "function") {
      this.disposables.push(
        this.orca.storage.onDidChange((change) => {
          if (change.key === UI_LOCALE_STORAGE_KEY) {
            void this.reloadUiLocaleFromStorage();
          }
        })
      );
    }

    this.disposables.push(
      this.orca.panels.handle("status", async (input) => {
        await this.acceptUiLocaleFromRequest(input);
        return this.buildStatusSnapshot();
      }),
      this.orca.panels.handle("refresh", async (input) => {
        await this.acceptUiLocaleFromRequest(input);
        this.actionMessage = null;
        this.actionError = null;
        await this.enqueueReload({ refreshProbes: true });
        return this.buildStatusSnapshot();
      }),
      this.orca.panels.handle("enableServe", async (input) => {
        await this.acceptUiLocaleFromRequest(input);
        await this.enqueueReload({ refreshProbes: true });
        await this.enqueueOperation(async () => {
          await this.enableServeInternal(false);
          await this.syncUi();
        });
        return this.buildStatusSnapshot();
      }),
      this.orca.panels.handle("disableServe", async (input) => {
        await this.acceptUiLocaleFromRequest(input);
        await this.enqueueReload({ refreshProbes: true });
        await this.enqueueOperation(async () => {
          await this.disableServeInternal();
          await this.syncUi();
        });
        return this.buildStatusSnapshot();
      }),
      this.orca.panels.handle("generatePairingLink", async (input): Promise<PairingLinkResult> => {
        await this.acceptUiLocaleFromRequest(input);
        await this.enqueueReload({ refreshProbes: true });
        return this.enqueueOperation(async () => {
          const tsStatus = await queryTailscaleServeStatus({
            tailscaleCommand: this.resolved.tailscaleCommand,
            httpsPort: this.resolved.httpsPort,
            proxyPort: this.resolved.proxyPort,
            runner: this.cliRunner
          });
          this.tailscaleStatus = tsStatus;
          const urls = buildPublicUrls(tsStatus.dnsName, this.resolved.httpsPort);
          if (!tsStatus.tailscaleRunning || !urls.publicOrigin || !urls.wssAddress) {
            throw new Error(
              tsStatus.error ??
                "Tailscale is not running or has no MagicDNS hostname yet."
            );
          }
          if (tsStatus.portState !== "serving_this_proxy") {
            throw new Error(
              `Tailscale Serve is not active for :${this.resolved.httpsPort} -> 127.0.0.1:${this.resolved.proxyPort}. Enable Tailscale Serve before generating a WSS pairing link.`
            );
          }
          return generateWssPairingLink({
            orcaCliCommand: this.resolved.orcaCliCommand,
            wssAddress: urls.wssAddress,
            publicOrigin: urls.publicOrigin,
            runner: this.cliRunner,
            nowMs: this.now()
          });
        });
      })
    );

    this.disposables.push(
      this.orca.commands.register("web-pwa.openPanel", async () => {
        await this.refreshProbes();
        await this.syncUi();
        const snap = this.buildStatusSnapshot();
        return getMessages(snap.locale).commandStatusSummary(snap);
      }),
      this.orca.commands.register("web-pwa.enableServe", async () => {
        await this.enqueueReload({ refreshProbes: true });
        return this.enqueueOperation(async () => {
          const message = await this.enableServeInternal(false);
          await this.syncUi();
          return message;
        });
      }),
      this.orca.commands.register("web-pwa.disableServe", async () => {
        await this.enqueueReload({ refreshProbes: true });
        return this.enqueueOperation(async () => {
          const message = await this.disableServeInternal();
          await this.syncUi();
          return message;
        });
      }),
      this.orca.commands.register("web-pwa.refresh", async () => {
        this.actionMessage = null;
        this.actionError = null;
        await this.enqueueReload({ refreshProbes: true });
        const snap = this.buildStatusSnapshot();
        return getMessages(snap.locale).commandStatusSummary(snap);
      })
    );
  }

  buildStatusSnapshot(): PluginStatusSnapshot {
    const locale = this.getActiveLocale();
    const identity = this.resolveIdentity();
    const urls = buildPublicUrls(this.tailscaleStatus.dnsName, this.resolved.httpsPort);
    const proxyRunning = Boolean(this.proxy?.isRunning());
    const proxyError = this.proxyStartError ?? this.proxy?.getLastError() ?? null;

    return toStrictJsonValue({
      language: this.resolved.language,
      locale,
      appName: identity.appName,
      shortName: identity.shortName,
      appNameSource: identity.appNameSource,
      themeColor: this.resolved.themeColor,
      backgroundColor: this.resolved.backgroundColor,
      httpsPort: this.resolved.httpsPort,
      proxyPort: this.resolved.proxyPort,
      upstreamPort: this.resolved.upstreamPort,
      autoManageTailscaleServe: this.resolved.autoManageTailscaleServe,
      useLocalOrcaIcon: this.resolved.useLocalOrcaIcon,
      customIconPath: this.resolved.customIconPath,
      localOrcaIconPath: this.resolved.localOrcaIconPath,
      iconSource: this.resolved.iconSource,
      activeIconPath: this.resolved.activeIconPath,
      publicOrigin: urls.publicOrigin,
      publicUrl: urls.publicUrl,
      publicWebUrl: urls.publicWebUrl,
      wssAddress: urls.wssAddress,
      orcaCliCommand: this.resolved.orcaCliCommand,
      tailscaleCommand: this.resolved.tailscaleCommand,
      proxy: {
        running: proxyRunning,
        bindHost: "127.0.0.1",
        proxyPort: this.resolved.proxyPort,
        upstreamPort: this.resolved.upstreamPort,
        localUrl: `http://127.0.0.1:${this.resolved.proxyPort}/web-index.html`,
        error: proxyError
      },
      upstream: this.upstreamStatus,
      tailscale: this.tailscaleStatus,
      configError: this.resolved.configError,
      actionMessage: this.actionMessage,
      actionError: this.actionError,
      updatedAtMs: this.now()
    }) as PluginStatusSnapshot;
  }

  private async syncUi(): Promise<void> {
    if (this.shuttingDown) {
      return;
    }
    const snapshot = this.buildStatusSnapshot();
    try {
      this.orca.panels.post("status.changed", snapshot);
    } catch {
      // Ignore post errors when no panel is open.
    }
    await this.syncStatusBar(snapshot);
  }

  private async syncStatusBar(snapshot?: PluginStatusSnapshot): Promise<void> {
    if (this.shuttingDown || !this.orca.host.has("statusBar.update")) {
      return;
    }
    const snap = snapshot ?? this.buildStatusSnapshot();
    const m = getMessages(snap.locale);
    const errorText = snap.proxy.error ?? snap.actionError ?? snap.tailscale.conflictMessage ?? snap.tailscale.error;

    let text: string;
    let tone: "neutral" | "accent" | "success" | "warning" | "danger";

    if (!snap.proxy.running || snap.proxy.error) {
      text = m.statusBarError;
      tone = "danger";
    } else if (snap.tailscale.portState === "conflict") {
      text = m.statusBarConflict(snap.httpsPort);
      tone = "warning";
    } else if (snap.tailscale.portState === "serving_this_proxy" && snap.upstream.reachable) {
      text = m.statusBarServing(snap.httpsPort);
      tone = "success";
    } else if (snap.tailscale.portState === "serving_this_proxy") {
      text = m.statusBarServing(snap.httpsPort);
      tone = "warning";
    } else {
      text = m.statusBarLocalOnly(snap.proxyPort);
      tone = "neutral";
    }

    const tooltip = m.statusBarTooltip({
      appName: snap.appName,
      proxyRunning: snap.proxy.running,
      proxyPort: snap.proxyPort,
      upstreamReachable: snap.upstream.reachable,
      serveState: snap.tailscale.portState,
      httpsPort: snap.httpsPort,
      publicWebUrl: snap.publicWebUrl,
      error: errorText
    });

    try {
      await this.orca.host.call("statusBar.update", {
        id: "status",
        text,
        icon: "globe",
        tone,
        tooltip
      });
    } catch {
      // Ignore desktop-only / teardown rejections.
    }
  }

  private startStatusTicker(): void {
    if (this.statusTicker) {
      clearInterval(this.statusTicker);
    }
    this.statusTicker = setInterval(() => {
      if (this.shuttingDown) {
        return;
      }
      void this.refreshProbes()
        .then(() => this.syncUi())
        .catch(() => {});
    }, this.pollIntervalMs);
    (this.statusTicker as unknown as { unref?: () => void }).unref?.();
  }
}

let activeController: WebPwaWorkerController | null = null;

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  if (activeController) {
    await activeController.stop();
    activeController = null;
  }
  const controller = new WebPwaWorkerController(orca);
  activeController = controller;
  await controller.start();
}

export async function deactivate(): Promise<void> {
  const controller = activeController;
  activeController = null;
  if (controller) {
    await controller.stop();
  }
}

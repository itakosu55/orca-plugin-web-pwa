import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  CodeView,
  Collapsible,
  env,
  Heading,
  IconButton,
  KeyValue,
  Markdown,
  plugin,
  read,
  Row,
  set,
  settings,
  shell,
  Spinner,
  Stack,
  storage,
  Table,
  Text,
  type PanelContext
} from "orca";
import {
  formatAppNameSource,
  formatIconSource,
  getMessages,
  normalizeLanguageSetting,
  resolveLocale,
  UI_LOCALE_STORAGE_KEY,
  type LanguageSetting,
  type SupportedLocale
} from "./i18n.ts";
import type { PairingLinkResult, PluginStatusSnapshot } from "./protocol.ts";

const statusAtom = atom<PluginStatusSnapshot | null>(null);
const languageAtom = atom<LanguageSetting | null>(null);
const busyAtom = atom<boolean>(false);
const rpcErrorAtom = atom<string | null>(null);
// Kept strictly in panel memory; never persisted to storage or logs.
const pairingLinkAtom = atom<PairingLinkResult | null>(null);

let lastSyncedUiLocale: string | null = null;
let panelActive = false;

function getCurrentEnvLocale(): string | undefined {
  return typeof env?.locale === "string" && env.locale.trim().length > 0
    ? env.locale.trim()
    : undefined;
}

function syncUiLocaleIfNeeded(rawLocale: string | undefined): void {
  const trimmed = typeof rawLocale === "string" ? rawLocale.trim() : "";
  if (!trimmed || trimmed === lastSyncedUiLocale) {
    return;
  }
  lastSyncedUiLocale = trimmed;
  if (typeof storage?.set === "function") {
    void storage.set(UI_LOCALE_STORAGE_KEY, trimmed).catch(() => {});
  }
}

async function runStatusAction(
  name: "status" | "refresh" | "enableServe" | "disableServe"
): Promise<void> {
  if (read(busyAtom)) {
    return;
  }
  set(busyAtom, true);
  set(rpcErrorAtom, null);
  try {
    const uiLocale = getCurrentEnvLocale();
    const next = await plugin.request(name, uiLocale ? { uiLocale } : undefined);
    set(statusAtom, next);
    set(languageAtom, next.language ?? null);
  } catch (err) {
    set(rpcErrorAtom, err instanceof Error ? err.message : String(err));
  } finally {
    set(busyAtom, false);
  }
}

async function runGeneratePairingLink(): Promise<void> {
  if (read(busyAtom)) {
    return;
  }
  set(busyAtom, true);
  set(rpcErrorAtom, null);
  try {
    const uiLocale = getCurrentEnvLocale();
    const link = await plugin.request(
      "generatePairingLink",
      uiLocale ? { uiLocale } : undefined
    );
    set(pairingLinkAtom, link);
  } catch (err) {
    set(rpcErrorAtom, err instanceof Error ? err.message : String(err));
  } finally {
    set(busyAtom, false);
  }
}

function getHeaderBadge(
  locale: SupportedLocale,
  status: PluginStatusSnapshot
): { label: string; tone: "success" | "warning" | "danger" | "neutral" } {
  const m = getMessages(locale);
  if (!status.proxy.running || status.proxy.error) {
    return { label: m.badgeStopped, tone: "danger" };
  }
  if (status.tailscale.portState === "conflict") {
    return { label: m.badgeConflict, tone: "warning" };
  }
  if (status.tailscale.portState === "serving_this_proxy") {
    return { label: m.badgeServing, tone: status.upstream.reachable ? "success" : "warning" };
  }
  return { label: m.badgeProxyOnly, tone: "neutral" };
}

export function setup(ctx: PanelContext): void {
  lastSyncedUiLocale = null;
  panelActive = true;
  set(pairingLinkAtom, null);

  ctx.subscriptions.push({
    dispose: () => {
      panelActive = false;
      lastSyncedUiLocale = null;
      set(pairingLinkAtom, null);
    }
  });

  const initialEnvLocale = getCurrentEnvLocale();
  syncUiLocaleIfNeeded(initialEnvLocale);

  if (typeof settings?.get === "function") {
    void settings
      .get("language")
      .then((value) => {
        if (!ctx.signal.aborted && value !== undefined && value !== null) {
          set(languageAtom, normalizeLanguageSetting(value));
        }
      })
      .catch(() => {});
  }

  if (typeof settings?.onDidChange === "function") {
    ctx.subscriptions.push(
      settings.onDidChange((change) => {
        if (change.key === "language" && typeof settings.get === "function") {
          void settings
            .get("language")
            .then((value) => {
              if (!ctx.signal.aborted) {
                set(languageAtom, normalizeLanguageSetting(value));
              }
            })
            .catch(() => {});
        }
      })
    );
  }

  ctx.subscriptions.push(
    plugin.on("status.changed", (next) => {
      set(statusAtom, next);
      if (next.language) {
        set(languageAtom, next.language);
      }
    })
  );

  void plugin
    .request("status", initialEnvLocale ? { uiLocale: initialEnvLocale } : undefined)
    .then((initial) => {
      if (!ctx.signal.aborted) {
        set(statusAtom, initial);
        if (initial.language && read(languageAtom) === null) {
          set(languageAtom, initial.language);
        }
      }
    })
    .catch((err) => {
      if (!ctx.signal.aborted) {
        set(rpcErrorAtom, err instanceof Error ? err.message : String(err));
      }
    });
}

export default function Panel() {
  const status = read(statusAtom);
  const configuredLanguage = read(languageAtom);
  const busy = read(busyAtom);
  const rpcError = read(rpcErrorAtom);
  const pairingLink = read(pairingLinkAtom);

  const currentEnvLocale = getCurrentEnvLocale();
  if (panelActive && currentEnvLocale && currentEnvLocale !== lastSyncedUiLocale) {
    queueMicrotask(() => {
      if (panelActive) {
        syncUiLocaleIfNeeded(currentEnvLocale);
      }
    });
  }

  const effectiveSetting = configuredLanguage ?? status?.language ?? "auto";
  const locale = resolveLocale(effectiveSetting, {
    uiLocale: currentEnvLocale ?? status?.locale
  });
  const m = getMessages(locale);

  if (!status && !rpcError) {
    return (
      <Stack gap="md">
        <Row justify="between" align="center">
          <Heading level={2}>{m.pluginName}</Heading>
          <Spinner label={m.loadingStatusLabel} />
        </Row>
        <Text muted size="sm">
          {m.connectingWorker}
        </Text>
      </Stack>
    );
  }

  const headerBadge = status ? getHeaderBadge(locale, status) : null;

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Row gap="xs" align="center">
          <Heading level={2}>{m.pluginName}</Heading>
          {headerBadge ? <Badge tone={headerBadge.tone}>{headerBadge.label}</Badge> : null}
        </Row>
        <IconButton
          icon="refresh"
          label={m.refreshLabel}
          tooltip={m.refreshTooltip}
          variant="ghost"
          size="sm"
          disabled={busy}
          onPress={() => void runStatusAction("refresh")}
        />
      </Row>

      {rpcError ? (
        <Callout tone="danger" title={m.workerRequestFailed} icon="error">
          <Text size="sm">{rpcError}</Text>
        </Callout>
      ) : null}

      {status?.configError ? (
        <Callout tone="warning" title={m.configurationWarning} icon="warning">
          <Text size="sm">{status.configError}</Text>
        </Callout>
      ) : null}

      {status?.proxy.error ? (
        <Callout tone="danger" title={m.proxyErrorTitle} icon="error">
          <Text size="sm">{status.proxy.error}</Text>
        </Callout>
      ) : null}

      {status?.tailscale.portState === "conflict" && status.tailscale.conflictMessage ? (
        <Callout tone="warning" title={m.portConflictTitle} icon="warning">
          <Text size="sm">{status.tailscale.conflictMessage}</Text>
        </Callout>
      ) : null}

      {status?.tailscale.error ? (
        <Callout tone="warning" title={m.tailscaleErrorTitle} icon="warning">
          <Text size="sm">{status.tailscale.error}</Text>
        </Callout>
      ) : null}

      {status?.actionError ? (
        <Callout tone="danger" title={m.actionErrorTitle} icon="error">
          <Text size="sm">{status.actionError}</Text>
        </Callout>
      ) : null}

      {status?.actionMessage ? (
        <Callout tone="success" title={m.actionSuccessTitle} icon="check">
          <Text size="sm">{status.actionMessage}</Text>
        </Callout>
      ) : null}

      {status ? (
        <>
          <Card title={m.identityCardTitle} description={m.identityCardDesc}>
            <Stack gap="sm">
              <KeyValue
                items={[
                  {
                    label: m.labelAppName,
                    value: m.appNameWithSource(
                      status.appName,
                      formatAppNameSource(locale, status.appNameSource)
                    )
                  },
                  { label: m.labelShortName, value: status.shortName },
                  {
                    label: m.labelPwaIcon,
                    value: formatIconSource(locale, status.iconSource)
                  },
                  {
                    label: m.labelPublicUrl,
                    value: status.publicWebUrl ?? m.labelNotReady,
                    code: Boolean(status.publicWebUrl),
                    tone: status.publicWebUrl ? "accent" : "neutral"
                  },
                  {
                    label: m.labelWssAddress,
                    value: status.wssAddress ?? m.labelNotReady,
                    code: Boolean(status.wssAddress)
                  }
                ]}
              />

              <Row gap="xs" wrap>
                <Button
                  size="sm"
                  variant="outline"
                  icon="open-external"
                  disabled={busy || !status.publicWebUrl}
                  onPress={() => {
                    if (status.publicWebUrl) {
                      void shell.openExternal(status.publicWebUrl).catch((err) => {
                        set(rpcErrorAtom, err instanceof Error ? err.message : String(err));
                      });
                    }
                  }}
                >
                  {m.openPublicUrl}
                </Button>
              </Row>
            </Stack>
          </Card>

          <Card title={m.serviceCardTitle} description={m.serviceCardDesc}>
            <Stack gap="sm">
              <KeyValue
                label={m.serviceKeyValueLabel}
                items={[
                  {
                    label: m.labelProxy,
                    value: status.proxy.running
                      ? m.proxyRunningValue(status.proxyPort)
                      : m.proxyStoppedValue(status.proxyPort),
                    tone: status.proxy.running ? "success" : "danger"
                  },
                  {
                    label: m.labelUpstream,
                    value: status.upstream.reachable
                      ? m.upstreamReachableValue(status.upstreamPort)
                      : m.upstreamUnreachableValue(status.upstreamPort),
                    tone: status.upstream.reachable ? "success" : "warning"
                  },
                  {
                    label: m.labelTailscale,
                    value: !status.tailscale.available
                      ? m.tailscaleUnavailableValue
                      : status.tailscale.tailscaleRunning && status.tailscale.dnsName
                        ? m.tailscaleRunningValue(status.tailscale.dnsName)
                        : m.tailscaleStoppedValue(status.tailscale.backendState ?? "unknown"),
                    tone: status.tailscale.tailscaleRunning ? "success" : "warning"
                  },
                  {
                    label: m.labelServe,
                    value:
                      status.tailscale.portState === "serving_this_proxy"
                        ? m.serveActiveValue(status.httpsPort, status.proxyPort)
                        : status.tailscale.portState === "conflict"
                          ? m.serveConflictValue(
                              status.httpsPort,
                              status.tailscale.existingTarget ?? "other"
                            )
                          : status.tailscale.portState === "not_configured"
                            ? m.serveNotConfiguredValue(status.httpsPort)
                            : m.serveUnavailableValue,
                    tone:
                      status.tailscale.portState === "serving_this_proxy"
                        ? "success"
                        : status.tailscale.portState === "conflict"
                          ? "warning"
                          : "neutral"
                  }
                ]}
              />

              <Row gap="xs" wrap>
                <Button
                  size="sm"
                  variant={
                    status.tailscale.portState === "serving_this_proxy" ? "outline" : "solid"
                  }
                  tone="accent"
                  icon="plug"
                  disabled={
                    busy ||
                    !status.tailscale.tailscaleRunning ||
                    status.tailscale.portState === "conflict" ||
                    status.tailscale.portState === "serving_this_proxy"
                  }
                  onPress={() => void runStatusAction("enableServe")}
                >
                  {m.enableServe}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  tone="danger"
                  icon="stop"
                  disabled={busy || status.tailscale.portState !== "serving_this_proxy"}
                  onPress={() => void runStatusAction("disableServe")}
                >
                  {m.disableServe}
                </Button>
              </Row>
            </Stack>
          </Card>

          <Card title={m.pairingCardTitle} description={m.pairingCardDesc}>
            <Stack gap="sm">
              <Row gap="xs" wrap>
                <Button
                  size="sm"
                  variant="solid"
                  tone="accent"
                  icon="link"
                  disabled={
                    busy ||
                    !status.tailscale.tailscaleRunning ||
                    !status.wssAddress ||
                    status.tailscale.portState !== "serving_this_proxy"
                  }
                  onPress={() => void runGeneratePairingLink()}
                >
                  {m.generatePairingLink}
                </Button>
                {pairingLink ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    icon="close"
                    disabled={busy}
                    onPress={() => set(pairingLinkAtom, null)}
                  >
                    {m.clearPairingLink}
                  </Button>
                ) : null}
              </Row>

              {pairingLink ? (
                <Stack gap="xs">
                  <Text size="xs" muted>
                    {m.pairingMemoryOnlyNote}
                  </Text>
                  <CodeView
                    code={pairingLink.webClientUrl}
                    label={m.pairingLinkCodeLabel}
                    wrap
                    maxHeight="sm"
                  />
                  <Row justify="between" align="center" wrap>
                    <Text size="xs" muted>
                      {`${m.pairingEndpointLabel}: ${pairingLink.endpoint}`}
                    </Text>
                    <Button
                      size="xs"
                      variant="outline"
                      icon="open-external"
                      onPress={() => {
                        void shell.openExternal(pairingLink.webClientUrl).catch((err) => {
                          set(rpcErrorAtom, err instanceof Error ? err.message : String(err));
                        });
                      }}
                    >
                      {m.openPairingLink}
                    </Button>
                  </Row>
                </Stack>
              ) : null}
            </Stack>
          </Card>

          <Collapsible title={m.installGuideTitle} defaultOpen={false}>
            <Markdown content={m.installGuideMarkdown(status.appName, status.publicWebUrl)} />
          </Collapsible>

          <Collapsible title={m.diagnosticsTitle} defaultOpen={false}>
            <Stack gap="sm">
              <KeyValue
                label={m.diagnosticsLabel}
                items={[
                  { label: m.labelHttpsPort, value: status.httpsPort },
                  { label: m.labelProxyPort, value: status.proxyPort },
                  { label: m.labelUpstreamPort, value: status.upstreamPort },
                  {
                    label: m.labelAutoManageServe,
                    value: status.autoManageTailscaleServe ? m.valueEnabled : m.valueDisabled
                  },
                  {
                    label: m.labelUseLocalOrcaIcon,
                    value: status.useLocalOrcaIcon ? m.valueEnabled : m.valueDisabled
                  },
                  { label: m.labelThemeColor, value: status.themeColor, code: true },
                  { label: m.labelBackgroundColor, value: status.backgroundColor, code: true },
                  {
                    label: m.labelCustomIcon,
                    value: status.activeIconPath ?? m.valueBuiltinIcons,
                    code: Boolean(status.activeIconPath)
                  },
                  { label: m.labelOrcaCli, value: status.orcaCliCommand, code: true },
                  { label: m.labelTailscaleCli, value: status.tailscaleCommand, code: true }
                ]}
              />

              {status.tailscale.otherServedPorts.length > 0 ? (
                <Table
                  label={m.otherServePortsTitle}
                  maxHeight="sm"
                  columns={[
                    { key: "port", label: m.colPort, width: "xs" },
                    { key: "target", label: m.colTarget, width: "lg" }
                  ]}
                  rows={status.tailscale.otherServedPorts.map((entry) => ({
                    key: String(entry.port),
                    cells: {
                      port: `:${entry.port}`,
                      target: entry.target
                    }
                  }))}
                />
              ) : null}
            </Stack>
          </Collapsible>
        </>
      ) : null}
    </Stack>
  );
}

import { useCallback, useMemo, type RefObject } from "react";

import type { ProviderAuth } from "~/app/useProviderAuth";
import type { Client } from "~/client";
import { fetchSetup } from "~/lib/setup";
import type { SkillsScope } from "~/lib/skills";
import type { ToolsTab } from "~/lib/toolsTab";
import type {
  AuthFlowEvent,
  HarnessMeta,
  QuotaStatus,
  SetupCheck,
  UsageReport,
} from "~/protocol";

import type { AuthWires } from "./AuthFlowDialog";

import { ChunkFallback } from "./ChunkFallback";
import { onDemand } from "./onDemand";

// The screens that take over the whole viewport in place of the app.

const UsagePage = onDemand(() => import("./Usage").then((m) => m.UsagePage), { shape: "page", title: "Usage" });
const ToolsPage = onDemand(() => import("./tools/ToolsPage").then((m) => m.ToolsPage), {
  shape: "page",
  title: "Tools",
});
// Opened by their own URL, with nothing under them to close to.
const SetupPage = onDemand(
  () => import("./Setup").then((m) => m.SetupPage),
  (load) => <ChunkFallback {...load} className="h-dvh p-6 text-sm" />,
);
const ThemePreview = onDemand(
  () => import("./ThemePreview").then((m) => m.ThemePreview),
  (load) => <ChunkFallback {...load} className="h-dvh p-6 text-sm" />,
);

/**
 * The account-level Usage page, over the whole viewport.
 *
 * Historical usage: the server aggregates the event log and prices it, so
 * the phone only ever downloads the bucketed result.
 */
export function UsageScreen({
  clientRef,
  quotas,
  onClose,
}: {
  clientRef: RefObject<Client | null>;
  quotas: QuotaStatus[];
  onClose: () => void;
}) {
  const loadReport = useCallback(
    async (range: string): Promise<UsageReport> => {
      const res = await clientRef.current!.command("usage_report", { range });
      return res.report as UsageReport;
    },
    [clientRef],
  );
  const refreshQuota = useCallback(
    async (instance: string): Promise<QuotaStatus[]> => {
      const res = await clientRef.current!.command("quota_refresh", { instance });
      return (res.quotas ?? []) as QuotaStatus[];
    },
    [clientRef],
  );
  return (
    <UsagePage
      quotas={quotas}
      onRefreshQuota={refreshQuota}
      loadReport={loadReport}
      onClose={onClose}
    />
  );
}

/**
 * The Skills page, with its MCP and Sign-ins tabs, over the whole viewport.
 * `scope` says whose skills it lists and which thread's session it asks.
 */
export function ToolsScreen({
  clientRef,
  scope,
  projects,
  tab,
  onClose,
}: {
  clientRef: RefObject<Client | null>;
  scope: SkillsScope;
  /** For naming the projects MCP servers belong to. */
  projects: { id: string; name: string }[];
  tab?: ToolsTab;
  onClose: () => void;
}) {
  const command = useCallback(
    (name: string, args: unknown) => clientRef.current!.command(name, args),
    [clientRef],
  );
  const wires = useMemo<AuthWires>(
    () => ({
      command,
      subscribe: (flowId: string, listener: (ev: AuthFlowEvent) => void) =>
        clientRef.current?.onAuthFlow(flowId, listener) ?? (() => {}),
    }),
    [command, clientRef],
  );
  return (
    <ToolsPage wires={wires} scope={scope} projects={projects} tab={tab} onClose={onClose} />
  );
}

/** The theme sample page at #themes. */
export function ThemePreviewScreen() {
  return (
    <ThemePreview />
  );
}

/**
 * The first-run setup page at /setup. The desktop app opens it on first launch
 * and whenever the server reports setup incomplete; any browser can visit it.
 */
export function SetupScreen({
  harnesses,
  auth,
  onAddAccount,
  onContinue,
}: {
  harnesses: HarnessMeta[];
  auth: ProviderAuth;
  /** Opens Providers settings on adding an account for this harness. */
  onAddAccount: (harnessId: string) => void;
  onContinue: () => void;
}) {
  const { openInstanceAuth, recheck } = auth;
  // A check names a harness; sign-in goes to its first account. A harness
  // with none has nothing to sign in to yet, so that is adding one.
  const onLogin = useCallback(
    (check: SetupCheck) => {
      const first = harnesses.find((h) => h.id === check.id)?.instances?.[0]?.id;
      if (first) openInstanceAuth(first);
      else onAddAccount(check.id);
    },
    [harnesses, openInstanceAuth, onAddAccount],
  );
  const addAccount = useCallback((check: SetupCheck) => onAddAccount(check.id), [onAddAccount]);
  // Reload the report when the server's view of the harnesses changes (a
  // recheck after sign-in lands here) and when a sign-in dialog opens or
  // closes, so a finished sign-in shows as ready without a button press.
  const dialogOpen = !!(auth.loginInstance || auth.authInstance);
  const refreshKey = useMemo(() => ({ harnesses, dialogOpen }), [harnesses, dialogOpen]);
  return (
    <SetupPage
      load={fetchSetup}
      onRecheck={recheck}
      onLogin={onLogin}
      onAddAccount={addAccount}
      onContinue={onContinue}
      refreshKey={refreshKey}
    />
  );
}

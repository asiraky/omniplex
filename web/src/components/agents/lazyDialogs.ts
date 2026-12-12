import { onDemand } from "~/components/onDemand";

// An agent's dialogs open from a menu, long after the first paint, and they
// carry the tools page's parts and the form controls. Kept out of the initial
// bundle, which is what a phone on 4G waits for.

export const NewAgentThreadDialog = onDemand(
  () => import("./NewAgentThreadDialog").then((m) => m.NewAgentThreadDialog),
  { shape: "dialog", title: "New thread", className: "sm:max-w-md" },
);
export const RestartAgentDialog = onDemand(() => import("./AgentDialogs").then((m) => m.RestartAgentDialog), {
  shape: "dialog",
  title: "Restart agent",
  className: "sm:max-w-sm",
});
export const ArchiveAgentDialog = onDemand(() => import("./AgentDialogs").then((m) => m.ArchiveAgentDialog), {
  shape: "dialog",
  title: "Archive agent",
  className: "sm:max-w-sm",
});

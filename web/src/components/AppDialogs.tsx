import type { ProjectActions } from "~/app/useProjectActions";
import type { ProviderAuth } from "~/app/useProviderAuth";
import type { Screens } from "~/app/useScreens";
import type { Wire } from "~/app/useWire";

import { onDemand } from "./onDemand";

const AccessPanel = onDemand(() => import("./Access").then((m) => m.AccessPanel), {
  shape: "sheet",
  title: "Reaching this server",
  className: "md:max-w-md",
});
const NewProject = onDemand(() => import("./NewProject").then((m) => m.NewProject), {
  shape: "task",
  title: "New project",
  className: "md:max-w-lg",
});
const InstanceAuthDialog = onDemand(() => import("./InstanceAuthDialog").then((m) => m.InstanceAuthDialog), {
  shape: "task",
  title: "Sign in",
  className: "md:max-w-md",
});
const LoginDialog = onDemand(() => import("./LoginDialog").then((m) => m.LoginDialog), {
  shape: "dialog",
  title: "Sign in",
  className: "h-[80dvh] max-h-[80dvh] w-[calc(100vw-1rem)] max-w-3xl sm:w-full",
});
const SettingsScreen = onDemand(() => import("./SettingsScreen").then((m) => m.SettingsScreen), {
  shape: "task",
  title: "Settings",
  className: "md:h-[min(90dvh,44rem)] md:max-w-3xl",
});

/** The dialogs and sheets the app opens over everything else. */
export function AppDialogs({
  wire,
  screens,
  auth,
  projects,
}: {
  wire: Wire;
  screens: Screens;
  auth: ProviderAuth;
  projects: ProjectActions;
}) {
  const { clientRef, access, setAccess } = wire;
  const { settings, setSettings, setNewProject } = screens;
  const { authInstance, setAuthInstance, loginInstance, setLoginInstance, recheck } = auth;
  // After a login, in the background: a failure leaves the list as it was.
  const refresh = () => void recheck().catch(() => {});
  return (
    <>
      {screens.showAccess && access && (
        <AccessPanel
          access={access}
          onEnableHTTPS={async () => {
            const res = await clientRef.current!.command("enable_https", {});
            if (res?.access) setAccess(res.access);
          }}
          onDisableHTTPS={async () => {
            const res = await clientRef.current!.command("disable_https", {});
            if (res?.access) setAccess(res.access);
          }}
          onClose={() => screens.setShowAccess(false)}
        />
      )}

      {authInstance && (
        <InstanceAuthDialog
          wires={auth.authWires}
          instanceId={authInstance}
          instanceName={auth.instanceName(authInstance)}
          onOpenTerminal={() => {
            setAuthInstance(null);
            setLoginInstance(authInstance);
          }}
          onClose={() => setAuthInstance(null)}
        />
      )}
      {loginInstance && (
        <LoginDialog
          instanceId={loginInstance}
          name={auth.instanceName(loginInstance)}
          onEnded={refresh}
          onClose={() => {
            setLoginInstance(null);
            refresh();
          }}
        />
      )}
      {screens.newProject && (
        <NewProject
          onCreate={projects.createProject}
          listRepos={projects.listRepos}
          onClose={() => setNewProject(false)}
        />
      )}
      {settings && (
        <SettingsScreen
          at={settings.at}
          projects={wire.projects}
          harnesses={wire.harnesses}
          userConfig={wire.userConfig}
          threadCounts={projects.threadCounts}
          onSaveUserConfig={wire.saveUserConfig}
          hasElevenLabsKey={wire.hasElevenLabsKey}
          onSetElevenLabsKey={wire.setElevenLabsKey}
          defaultAssistantPrompt={wire.defaultAssistantPrompt}
          providers={{
            wires: auth.authWires,
            onOpenTerminal: setLoginInstance,
            onRecheck: recheck,
          }}
          project={{
            onSave: projects.saveProject,
            onAddFolder: projects.addFolder,
            onRemoveFolder: projects.removeFolder,
            listRepos: projects.listRepos,
            onDelete: projects.deleteProject,
          }}
          onAddProject={() => {
            setSettings(null);
            setNewProject(true);
          }}
          onClose={() => setSettings(null)}
        />
      )}
    </>
  );
}

import { PlusIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";

import { useDraft, type DraftStore } from "~/app/draftStore";
import { NEW_THREAD } from "~/app/threadKeys";
import type { DraftPreset } from "~/app/useThreadSelection";
import { uuid, type ConnectionStatus } from "~/client";
import type { Attachment } from "~/lib/attachments";
import { Composer, type ComposerHandle } from "~/components/Composer";
import { useComposerItems } from "~/components/composer/useComposerItems";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { saveLastProject } from "~/lib/lastProject";
import type { LocalSend } from "~/rows";
import type {
  ComposerItem,
  HarnessMeta,
  Project,
  UserConfig,
  Workspace,
} from "~/protocol";
import { preloadQueuedCard } from "./transcript/loadQueuedCard";
import { SentPrompts } from "./transcript/SentPrompts";
import { AgentTools } from "./threadDraft/AgentTools";
import { CompareChips } from "./threadDraft/CompareChips";
import { DraftHero } from "./threadDraft/DraftHero";
import { GitChip } from "./threadDraft/GitChip";
import { InstanceAlerts } from "./threadDraft/InstanceAlerts";
import { PinToggle } from "./threadDraft/PinToggle";
import { FolderChip, ProjectChip } from "./threadDraft/ScopeChips";
import { toolClass } from "./threadDraft/shared";
import { threadChoices, useAgentChoice } from "./threadDraft/useAgentChoice";
import { useCompare } from "./threadDraft/useCompare";
import { useDraftScope } from "./threadDraft/useDraftScope";
import { useRememberedChoices } from "./threadDraft/useRememberedChoices";
import {
  useWorkspaceChoice,
  type IssueListing,
} from "./threadDraft/useWorkspaceChoice";

export type { IssueListing };

// No thread exists yet; the server transcribes without one.
const NO_THREAD = {};
const NO_ATTACHMENTS: Attachment[] = [];

export interface NewThreadInput {
  projectId: string;
  /** The folder the thread works in; empty means the whole project. */
  folderId: string;
  harness: string;
  /** The provider instance to run under; empty means the harness's default. */
  instance: string;
  model: string;
  mode: string;
  effort: string;
  /** The service tier, "" for standard speed; set only when Fast is on and the model has one. */
  serviceTier: string;
  /** Empty agent fields are deliberate harness defaults, not omitted values. */
  agentSettingsExplicit: boolean;
  branch: string;
  workspace: string;
  workspacePath: string;
  /** The ref a new worktree branches from; empty defers to the folder default. */
  baseRef: string;
  /** The first message. The thread is created carrying it. */
  text: string;
  /** Starts the thread in the sidebar's Pinned section. */
  pinned: boolean;
  /** Named up front, so the title the first prompt would give is not used. */
  title?: string;
  /** An assistant chat: no project, on the assistant prompt. */
  assistant?: boolean;
  /** With `assistant`: never written to disk, and gone once closed. */
  private?: boolean;
}

/** One thread of a compare send, and the model's name for saying it did not start. */
export interface CompareRun {
  input: NewThreadInput;
  label: string;
}

const FILES_WITH_COMPARE = "Files go to one thread: remove them or the extra models";

/** Why sending is not possible yet, or "" when it is. */
function blockerFor({
  status,
  project,
  ready,
  missingWorktree,
  filesWithCompare,
  loadingSpaces,
  starting,
}: {
  status: ConnectionStatus;
  project: Project | undefined;
  ready: boolean;
  missingWorktree: boolean;
  filesWithCompare: boolean;
  loadingSpaces: boolean;
  starting: boolean;
}) {
  if (status !== "online") return "Reconnecting…";
  if (!project) return "Add a project first";
  if (!ready) return "Sign in to a model to start";
  if (missingWorktree) return "Pick a worktree to continue on";
  // Each thread would need its own upload of every file, over a phone link.
  if (filesWithCompare) return FILES_WITH_COMPARE;
  // The busy warning is made of this list, so wait for it.
  if (loadingSpaces) return "Loading worktrees…";
  if (starting) return "Starting…";
  return "";
}

/**
 * A thread before it exists: the composer, with the choices that shape the
 * thread as chips above it. Every chip starts on what was last used in the
 * project, so the usual case is typing and sending. Sending creates the thread
 * with the message already in it.
 */
export function ThreadDraft({
  projects,
  activeProjectId,
  onProjectChange,
  harnesses,
  userConfig,
  status,
  drafts,
  onStart,
  onCompare,
  attachments,
  onAttachFiles,
  onRemoveAttachment,
  onListWorkspaces,
  onListIssues,
  onListComposerItems,
  onAddProject,
  onSettings,
  onRecheck,
  onLogin,
  onManageProviders,
  onAddAccount,
  preset,
  composerRef,
  dictate = false,
}: {
  projects: Project[];
  activeProjectId?: string;
  /** The person picked another project for this draft. */
  onProjectChange?: (projectId: string) => void;
  harnesses: HarnessMeta[];
  userConfig: UserConfig | null;
  status: ConnectionStatus;
  /** Where the message being typed lives, under the not-yet-a-thread key. */
  drafts: DraftStore;
  /** `schedule` starts the thread empty and opens a schedule for the message. */
  /** `commandId` is the message's id, the one the draft drew it under. */
  onStart: (input: NewThreadInput, schedule?: boolean, commandId?: string) => Promise<void>;
  /**
   * Starts one thread per model, the draft's own first. Throws only when none
   * started. Absent, there is no comparing.
   */
  onCompare?: (runs: CompareRun[]) => Promise<void>;
  /** Files for the first message, held until the thread exists. */
  attachments?: Attachment[];
  onAttachFiles?: (files: File[]) => void;
  onRemoveAttachment?: (key: string) => void;
  onListWorkspaces: (
    projectId: string,
    folderId: string,
  ) => Promise<Workspace[]>;
  /** Separate from the workspaces so `gh` being slow cannot hold anything up. */
  onListIssues: (projectId: string, folderId: string) => Promise<IssueListing>;
  /** What the chosen provider completes where the thread would start — the
      chosen folder, or the existing worktree of it — before a thread is there to
      ask. */
  onListComposerItems: (
    harness: string,
    instance: string,
    projectId: string,
    folderId: string,
    workspacePath: string,
  ) => Promise<ComposerItem[]>;
  onAddProject: () => void;
  onSettings: (project: Project) => void;
  onRecheck: () => void;
  /** Open the harness's own sign-in for one instance; absent when the server cannot run one. */
  onLogin?: (instanceId: string) => void;
  /** Open the providers screen, for when signing in is not the fix. */
  onManageProviders?: () => void;
  /** Open adding an account: for this harness, or null to ask which. */
  onAddAccount?: (harnessId: string | null) => void;
  /**
   * Where the draft was asked to open, over what was last used. Read on mount
   * only: the app keys the draft per request.
   */
  preset?: DraftPreset;
  composerRef?: RefObject<ComposerHandle | null>;
  /** An ElevenLabs key is stored, so the composer gets a mic. */
  dictate?: boolean;
}) {
  // Read here, not handed down by the app, so typing the first message
  // rerenders this draft and not the app around it.
  const draft = useDraft(drafts, NEW_THREAD);
  const onDraftChange = useCallback(
    (text: string) => drafts.set(NEW_THREAD, text),
    [drafts],
  );
  const presetProject = preset?.projectId ?? activeProjectId;
  // Opened from a thread to carry on beside it: the same agent, in its
  // project only. Worked out once, like everything else the preset says.
  const [seed] = useState(() => {
    const agent = preset?.agent;
    if (!agent || !presetProject) return undefined;
    const project = projects.find((p) => p.id === presetProject);
    const prefs = threadChoices(agent, project, harnesses, userConfig);
    return { projectId: presetProject, harness: agent.harness, prefs };
  });
  const remembered = useRememberedChoices(seed);
  const where = useDraftScope(
    projects,
    presetProject,
    remembered.preferences,
    preset?.folderId,
  );
  const { project, scope, gitScope } = where;
  const sources = { project, remembered: where.remembered, harnesses, userConfig };
  const agent = useAgentChoice(sources, remembered);
  const primary = {
    harness: agent.harnessId,
    instance: agent.instance?.id ?? "",
    model: agent.model,
  };
  const modelLabel =
    agent.instance?.models.find((m) => m.id === agent.model)?.label ?? "";
  const compare = useCompare(sources, primary, modelLabel || agent.model, !!gitScope && !!onCompare);
  const git = useWorkspaceChoice({
    project,
    gitScope,
    remembered: where.remembered,
    onListWorkspaces,
    onListIssues,
    preset: preset && { ...preset, projectId: presetProject },
    forceWorktree: compare.comparing,
  });
  const ownComposer = useRef<ComposerHandle | null>(null);
  const composer = composerRef ?? ownComposer;
  // Asked for from the keyboard or the palette, the cursor goes straight into
  // the box: the rest is already chosen. Once, when the box first exists,
  // which is after the project list if the draft opened before it.
  const focusPending = useRef(!!preset?.focus);
  const hasProjects = projects.length > 0;
  useEffect(() => {
    if (!hasProjects || !focusPending.current || !composer.current) return;
    focusPending.current = false;
    composer.current.focusEnd();
  }, [hasProjects, composer]);
  const [starting, setStarting] = useState(false);
  // The message on its way while the thread is made, drawn as the prompt it
  // will be from the moment the composer empties, until the thread opens on
  // it or it comes back to the composer.
  const [sent, setSent] = useState<LocalSend | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The toggle beside the composer. Untouched, it follows the setting, which
  // may arrive after the draft has mounted.
  const [pinChoice, setPinChoice] = useState<boolean | null>(null);
  const pinned = pinChoice ?? userConfig?.pinNewThreads !== false;

  const harnessId = agent.harnessId;
  const instanceId = agent.instance?.id ?? "";
  const projectId = project?.id ?? "";
  const folderId = scope?.id ?? "";
  // An existing worktree is on its own branch, with its own project skills.
  const worktreePath = git.sent.workspacePath;
  const loadComposerItems = useCallback(
    async () =>
      harnessId && projectId
        ? onListComposerItems(
            harnessId,
            instanceId,
            projectId,
            folderId,
            worktreePath,
          )
        : [],
    [onListComposerItems, harnessId, instanceId, projectId, folderId, worktreePath],
  );
  const listed = useComposerItems(
    loadComposerItems,
    [harnessId, instanceId, projectId, folderId, worktreePath].join("\n"),
  );
  // Every entry listed for a draft is prompt text, so there is nothing a
  // message starting with a slash has to wait to find out.
  const catalogue = useMemo(() => ({ ...listed, ready: true }), [listed]);

  const filesWithCompare = compare.comparing && !!attachments?.some((a) => a.status !== "error");
  const blocker = blockerFor({
    status,
    project,
    ready: agent.instance?.availability?.state === "ready",
    missingWorktree: git.kind === "attach" && !git.choice.attachPath,
    filesWithCompare,
    loadingSpaces: git.loadingSpaces,
    starting,
  });

  const start = async (text: string, schedule = false) => {
    if (!project || blocker) return;
    setStarting(true);
    setError(null);
    // A schedule does not send it now.
    // The message's id from here on, so each view that draws it after this
    // one takes the same bubble over.
    const commandId = uuid();
    if (!schedule) {
      const going = (attachments ?? []).filter((a) => a.status !== "error");
      setSent({ commandId, text, attachments: going, status: "pending" });
      // Where the thread will show it next, while its harness starts.
      preloadQueuedCard();
    }
    const input: NewThreadInput = {
      projectId: project.id,
      folderId: scope?.id ?? "",
      harness: agent.harnessId,
      instance: agent.instance?.id ?? "",
      model: agent.effectiveModel,
      mode: agent.mode,
      effort: agent.effort,
      serviceTier: agent.serviceTier,
      agentSettingsExplicit: true,
      ...git.sent,
      text,
      pinned,
    };
    const comparing = compare.comparing;
    try {
      if (comparing && onCompare) {
        await onCompare(compare.runs(input));
        compare.clear();
      } else {
        await onStart(input, schedule, commandId);
      }
      saveLastProject(project.id);
      remembered.recordStart(project.id, {
        harness: agent.harnessId,
        folderId: scope?.id ?? "",
        // A worktree forced by comparing is not what the project chose.
        copy: gitScope && !comparing ? git.kind !== "main" : where.remembered?.copy,
      });
    } catch (e) {
      // The composer cleared itself on send; the message goes back.
      onDraftChange(text);
      setSent(null);
      setError(e instanceof Error ? e.message : String(e));
      setStarting(false);
    }
  };

  if (projects.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-4 px-6 pb-16 text-center">
        <p className="text-muted-foreground max-w-xs text-[13px]">
          Add a project once, then start every thread from here.
        </p>
        <Button onClick={onAddProject}>
          <PlusIcon />
          New project
        </Button>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {sent ? (
        // Where the attaching view and then the thread's transcript will have
        // it: at the top, as the transcript lifts the newest prompt.
        <SentPrompts sends={[sent]} threadId="" className="pt-6" />
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center px-4 pb-6 text-center">
          <DraftHero
            project={project?.name ?? ""}
            workspace={gitScope ? git.label : ""}
            harness={agent.harnessId}
            model={modelLabel}
          />
        </div>
      )}

      <div className="mx-auto w-full max-w-3xl space-y-2 px-4 md:px-5">
        <InstanceAlerts
          harnesses={harnesses}
          instances={agent.instances}
          onLogin={onLogin}
          onRecheck={onRecheck}
          onManageProviders={onManageProviders}
          onAddAccount={onAddAccount}
        />

        {/* The placeholder that says why send is held is hidden under the
            message already typed, and this one is easy to walk into. */}
        {filesWithCompare && (
          <p className="text-muted-foreground text-[12px]">{FILES_WITH_COMPARE}</p>
        )}

        {error && (
          <Alert variant="destructive">
            <AlertDescription className="text-[12px] break-words">
              {error}
            </AlertDescription>
          </Alert>
        )}
      </div>

      {/* A block wrapper: the composer centres itself with auto margins,
          which in this flex column would shrink it to its content. */}
      <div>
        <Composer
          key="new-thread"
          ref={composer}
          tools={(place) => {
            // The toolbar's touch-height controls, or the drawer's chips.
            const toolSize = place === "row" ? toolClass : undefined;
            return (
              <>
                <AgentTools
                  harness={agent.selected}
                  modes={agent.modes}
                  modeId={agent.displayModeId}
                  supports1m={agent.supports1m}
                  want1m={agent.want1m}
                  onPickMode={(mode) => agent.remember({ mode })}
                  onToggle1m={() => agent.remember({ want1m: !agent.want1m })}
                  className={toolSize}
                />
                <PinToggle
                  pinned={pinned}
                  onToggle={() => setPinChoice(!pinned)}
                  className={toolSize}
                />
              </>
            );
          }}
          footer={
            // Where the thread runs, under the box: quiet, since it is
            // usually right already.
            <>
              <ProjectChip
                projects={projects}
                project={project}
                onPick={(id) => {
                  where.pickProject(id);
                  onProjectChange?.(id);
                }}
                onSettings={onSettings}
                onAddProject={onAddProject}
              />
              {where.folders.length > 1 && (
                <FolderChip
                  folders={where.folders}
                  scope={scope}
                  onPick={where.pickFolder}
                />
              )}
              {gitScope && (
                <GitChip folder={gitScope} git={git} userConfig={userConfig} />
              )}
              {gitScope && onCompare && (
                <CompareChips harnesses={harnesses} primary={primary} compare={compare} />
              )}
            </>
          }
          draft={draft}
          onDraftChange={onDraftChange}
          catalogue={catalogue}
          disabled={false}
          sendDisabled={!!blocker}
          disabledPlaceholder={blocker}
          busy={false}
          onSend={(text) => void start(text)}
          onSchedule={() => void start(draft, true)}
          // A schedule fires one prompt into one thread.
          scheduleBlocked={compare.comparing ? "Not while comparing models" : undefined}
          // Gone with the message they went with, and back with it if it fails.
          attachments={sent ? NO_ATTACHMENTS : attachments}
          onAttachFiles={onAttachFiles}
          onRemoveAttachment={onRemoveAttachment}
          onCancel={() => {}}
          dictation={dictate ? NO_THREAD : undefined}
          harnesses={harnesses}
          anyHarness
          harness={agent.harnessId}
          instance={agent.instance?.id ?? ""}
          model={agent.model}
          effort={agent.effort}
          serviceTier={agent.serviceTier}
          onSwitchModel={agent.switchModel}
          onSwitchEffort={(effort) => agent.remember({ effort })}
          onSwitchServiceTier={(tier) => agent.remember({ fast: tier !== "" })}
          onPickInstance={agent.pickInstance}
          onSwitchAccount={agent.switchAccount}
        />
      </div>
    </div>
  );
}

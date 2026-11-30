import type { RefObject } from "react";

import type { PaletteAction } from "~/components/CommandPalette";
import type { ComposerHandle } from "~/components/Composer";
import { useTheme, type Theme } from "~/lib/theme";
import type { Agent, ThreadMeta } from "~/protocol";
import { unread } from "~/threadStatus";

const THEMES: { value: Theme; label: string }[] = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: "system", label: "System" },
];

/**
 * What the palette can do beyond threads: to the open thread, then to the
 * app. Built fresh each render from what is on screen, so a row is only there
 * when it would do something.
 */
export function usePaletteActions({
  meta,
  agent,
  threadOpen,
  transcriptShown,
  turnRunning,
  composerOpen,
  composerRef,
  onSetPinned,
  onSetAgentPinned,
  onSetUnread,
  onCopyTranscript,
  onFindInThread,
  onCopyLink,
  onDelete,
  onTogglePanel,
  onOpenDiff,
  onStopTurn,
  restart,
  onNewThreadHere,
  onNewAssistant,
  onNewProject,
  onSettings,
  onUsage,
  onSkills,
  onTerminal,
  onToggleSidebar,
  onShortcuts,
}: {
  /** The open thread, once the list has it. */
  meta: ThreadMeta | undefined;
  /** The agent on screen: its page, or its thread. */
  agent: Agent | undefined;
  threadOpen: boolean;
  /** The open thread's transcript is on screen, not behind a full-page screen. */
  transcriptShown: boolean;
  turnRunning: boolean;
  /** A composer is on screen: the open thread's or a draft's. */
  composerOpen: boolean;
  composerRef: RefObject<ComposerHandle | null>;
  onSetPinned: (threadId: string, pinned: boolean) => void;
  onSetAgentPinned: (agentId: string, pinned: boolean) => void;
  onSetUnread: (threadId: string, unread: boolean) => void;
  onCopyTranscript: () => void;
  onFindInThread: () => void;
  onCopyLink: (threadId: string) => void;
  onDelete: (meta: ThreadMeta) => void;
  onTogglePanel: () => void;
  onOpenDiff: () => void;
  onStopTurn: () => void;
  /** Restarting the open thread's harness, where the server would take it. */
  restart: {
    can: boolean;
    /** One waits on the running turn, and the row takes it back. */
    pending: boolean;
    /** One asked for is under way. */
    restarting: boolean;
    onRestart: () => void;
    onCancel: () => void;
  };
  onNewThreadHere: () => void;
  /** An assistant chat outside any project; `private` starts it kept off disk. */
  onNewAssistant: (isPrivate: boolean) => void;
  onNewProject: () => void;
  onSettings: () => void;
  onUsage: () => void;
  onSkills: () => void;
  /** Opens the shell on the box, in the main pane. */
  onTerminal: () => void;
  onToggleSidebar: () => void;
  onShortcuts: () => void;
}): PaletteAction[] {
  const { theme, setTheme } = useTheme();
  const actions: PaletteAction[] = [];
  const thread = (a: Omit<PaletteAction, "group">) => actions.push({ ...a, group: "Thread" });
  const app = (a: Omit<PaletteAction, "group">) => actions.push({ ...a, group: "App" });

  // An agent's thread is the agent's: it is never pinned, renamed or deleted,
  // only archived by starting the agent a new one. The agent is what pins.
  const agentThread = !!meta?.agentId;
  if (agent) {
    thread({
      id: "pin-agent",
      label: agent.pinned ? "Unpin agent" : "Pin agent",
      keywords: ["pin", "top", agent.name],
      run: () => onSetAgentPinned(agent.id, !agent.pinned),
    });
  }
  if (threadOpen && meta) {
    if (!agentThread) {
      thread({
        id: "pin",
        label: meta.pinned ? "Unpin thread" : "Pin thread",
        keywords: ["pin", "top"],
        run: () => onSetPinned(meta.id, !meta.pinned),
      });
    }
    // As the row's menu has it: a thread whose log is empty has nothing to be
    // unread about.
    if (unread(meta)) {
      thread({ id: "read", label: "Mark read", keywords: ["seen"], run: () => onSetUnread(meta.id, false) });
    } else if (meta.headSeq > 0) {
      thread({
        id: "unread",
        label: "Mark unread",
        keywords: ["later", "new"],
        run: () => onSetUnread(meta.id, true),
      });
    }
  }
  if (transcriptShown) {
    thread({
      id: "find",
      label: "Find in thread",
      command: "findInThread",
      keywords: ["search", "match"],
      // A frame later the palette has handed focus back to where it was
      // opened from, and the find field can take it.
      run: () => window.requestAnimationFrame(onFindInThread),
    });
  }
  if (threadOpen) {
    thread({
      id: "copy",
      label: "Copy transcript",
      command: "copyTranscript",
      keywords: ["markdown", "clipboard"],
      run: onCopyTranscript,
    });
    if (meta) {
      thread({
        id: "copy-link",
        label: "Copy thread link",
        keywords: ["url", "share", "clipboard"],
        run: () => onCopyLink(meta.id),
      });
      if (!agentThread) {
        thread({ id: "delete", label: "Delete thread…", keywords: ["remove", "finish"], run: () => onDelete(meta) });
      }
    }
    thread({
      id: "panel",
      label: "Toggle side panel",
      command: "togglePanel",
      keywords: ["terminal", "files", "jobs"],
      run: onTogglePanel,
    });
    thread({ id: "diff", label: "Open diff", command: "openDiff", keywords: ["changes"], run: onOpenDiff });
    if (restart.can && !restart.restarting) {
      thread(
        restart.pending
          ? { id: "cancel-restart", label: "Cancel restart", keywords: ["restart", "reload"], run: restart.onCancel }
          : {
              id: "restart",
              label: "Restart thread",
              keywords: ["reload", "relaunch", "system prompt", "mcp", "skills"],
              run: restart.onRestart,
            },
      );
    }
    if (turnRunning) {
      thread({
        id: "stop",
        label: "Stop the turn",
        command: "stopTurn",
        keywords: ["cancel", "interrupt"],
        run: onStopTurn,
      });
    }
  }
  if (composerOpen) {
    // The palette is still closing when an action runs, and opening the
    // picker under a closing dialog would have the dialog's dismissal close
    // it again. A frame later it is gone, as with the composer's /model.
    const picker = (focus: "model" | "effort") => () =>
      window.requestAnimationFrame(() => composerRef.current?.openModelPicker(focus));
    thread({
      id: "model",
      label: "Model picker",
      command: "modelPicker",
      keywords: ["harness", "switch"],
      run: picker("model"),
    });
    thread({
      id: "effort",
      label: "Reasoning effort",
      command: "effort",
      keywords: ["thinking"],
      run: picker("effort"),
    });
  }

  app({
    id: "new-here",
    label: "New thread in this project",
    command: "newThreadHere",
    keywords: ["create", "start"],
    run: onNewThreadHere,
  });
  app({
    id: "new-assistant",
    label: "New assistant chat",
    command: "newAssistant",
    keywords: ["create", "start", "chat", "ask", "general"],
    run: () => onNewAssistant(false),
  });
  app({
    id: "new-private",
    label: "New private chat",
    keywords: ["incognito", "ephemeral", "throwaway", "assistant", "temporary"],
    run: () => onNewAssistant(true),
  });
  app({ id: "new-project", label: "New project", keywords: ["add", "repository"], run: onNewProject });
  app({ id: "settings", label: "Settings", command: "settings", keywords: ["preferences"], run: onSettings });
  app({ id: "usage", label: "Usage", keywords: ["cost", "tokens", "limits"], run: onUsage });
  app({ id: "skills", label: "Skills", keywords: ["tools", "mcp"], run: onSkills });
  app({
    id: "terminal",
    label: "Terminal",
    command: "toggleTerminal",
    keywords: ["shell", "box", "console", "tmux"],
    run: onTerminal,
  });
  app({
    id: "sidebar",
    label: "Toggle threads",
    command: "toggleSidebar",
    keywords: ["sidebar", "list"],
    run: onToggleSidebar,
  });
  for (const t of THEMES) {
    if (t.value === theme) continue;
    app({
      id: `theme-${t.value}`,
      label: `Theme: ${t.label}`,
      keywords: ["appearance", "mode"],
      run: () => setTheme(t.value),
    });
  }
  app({
    id: "shortcuts",
    label: "Keyboard shortcuts",
    command: "shortcutsHelp",
    keywords: ["keys", "help", "hotkeys"],
    run: onShortcuts,
  });

  return actions;
}

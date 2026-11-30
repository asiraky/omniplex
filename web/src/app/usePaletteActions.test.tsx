// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ThemeProvider } from "~/components/ThemeProvider";
import type { Agent, ThreadMeta } from "~/protocol";
import "~/test/harness";

import { usePaletteActions } from "./usePaletteActions";

type Args = Parameters<typeof usePaletteActions>[0];

function actions(over: Partial<Args>) {
  const args = {
    meta: { id: "a", title: "One", headSeq: 1 } as ThreadMeta,
    agent: undefined as Agent | undefined,
    threadOpen: true,
    transcriptShown: true,
    turnRunning: false,
    composerOpen: false,
    composerRef: { current: null },
    onSetPinned: vi.fn(),
    onSetAgentPinned: vi.fn(),
    onSetUnread: vi.fn(),
    onCopyTranscript: vi.fn(),
    onFindInThread: vi.fn(),
    onCopyLink: vi.fn(),
    onDelete: vi.fn(),
    onTogglePanel: vi.fn(),
    onOpenDiff: vi.fn(),
    onStopTurn: vi.fn(),
    restart: { can: true, pending: false, restarting: false, onRestart: vi.fn(), onCancel: vi.fn() },
    onNewThreadHere: vi.fn(),
    onNewAssistant: vi.fn(),
    onNewProject: vi.fn(),
    onSettings: vi.fn(),
    onUsage: vi.fn(),
    onSkills: vi.fn(),
    onTerminal: vi.fn(),
    onToggleSidebar: vi.fn(),
    onShortcuts: vi.fn(),
    ...over,
  };
  const { result } = renderHook(() => usePaletteActions(args), { wrapper: ThemeProvider });
  return { args, list: result.current };
}

describe("usePaletteActions: copy thread link", () => {
  it("copies the open thread's link", () => {
    const { args, list } = actions({});
    list.find((a) => a.id === "copy-link")!.run();
    expect(args.onCopyLink).toHaveBeenCalledWith("a");
  });

  it("offers no link with no thread open", () => {
    const { list } = actions({ threadOpen: false, meta: undefined });
    expect(list.some((a) => a.id === "copy-link")).toBe(false);
  });
});

describe("usePaletteActions: agent threads", () => {
  it("offers no pin or delete on an agent's thread", () => {
    const { list } = actions({ meta: { id: "a", title: "One", headSeq: 1, agentId: "ag1" } as ThreadMeta });
    expect(list.some((a) => a.id === "pin" || a.id === "delete")).toBe(false);
    expect(list.some((a) => a.id === "copy-link")).toBe(true);
  });

  it("still offers them on any other thread", () => {
    const { list } = actions({});
    expect(list.some((a) => a.id === "pin")).toBe(true);
    expect(list.some((a) => a.id === "delete")).toBe(true);
  });

  it("pins the agent on screen instead, and unpins a pinned one", () => {
    const meta = { id: "a", title: "One", headSeq: 1, agentId: "ag1" } as ThreadMeta;
    const pin = actions({ meta, agent: { id: "ag1", name: "backlog" } as Agent });
    const action = pin.list.find((a) => a.id === "pin-agent")!;
    expect(action.label).toBe("Pin agent");
    action.run();
    expect(pin.args.onSetAgentPinned).toHaveBeenCalledWith("ag1", true);

    const unpin = actions({ meta, agent: { id: "ag1", name: "backlog", pinned: true } as Agent });
    unpin.list.find((a) => a.id === "pin-agent")!.run();
    expect(unpin.args.onSetAgentPinned).toHaveBeenCalledWith("ag1", false);
  });

  it("offers no agent pin with no agent on screen", () => {
    expect(actions({}).list.some((a) => a.id === "pin-agent")).toBe(false);
  });
});

describe("usePaletteActions: restart thread", () => {
  const restart = (over: Partial<Args["restart"]>) => ({
    can: true,
    pending: false,
    restarting: false,
    onRestart: vi.fn(),
    onCancel: vi.fn(),
    ...over,
  });

  it("restarts the open thread", () => {
    const { args, list } = actions({ restart: restart({}) });
    list.find((a) => a.id === "restart")!.run();
    expect(args.restart.onRestart).toHaveBeenCalledOnce();
    expect(list.some((a) => a.id === "cancel-restart")).toBe(false);
  });

  it("takes back a restart waiting on the turn instead", () => {
    const { args, list } = actions({ restart: restart({ pending: true }) });
    list.find((a) => a.id === "cancel-restart")!.run();
    expect(args.restart.onCancel).toHaveBeenCalledOnce();
    expect(list.some((a) => a.id === "restart")).toBe(false);
  });

  it.each([
    ["the thread cannot restart", { can: false }],
    ["one is under way", { restarting: true }],
  ])("is not offered when %s", (_, over) => {
    const { list } = actions({ restart: restart(over) });
    expect(list.some((a) => a.id === "restart" || a.id === "cancel-restart")).toBe(false);
  });
});

describe("usePaletteActions: find in thread", () => {
  it("opens the find bar a frame after the palette lets go", () => {
    vi.useFakeTimers();
    try {
      const { args, list } = actions({});
      list.find((a) => a.id === "find")!.run();
      expect(args.onFindInThread).not.toHaveBeenCalled();
      vi.runAllTimers();
      expect(args.onFindInThread).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("is not offered while a full-page screen covers the transcript", () => {
    const { list } = actions({ transcriptShown: false });
    expect(list.some((a) => a.id === "find")).toBe(false);
    expect(list.some((a) => a.id === "copy")).toBe(true);
  });
});

describe("usePaletteActions: terminal", () => {
  it("opens the box terminal with or without a thread open", () => {
    for (const over of [{}, { threadOpen: false, meta: undefined }]) {
      const { args, list } = actions(over);
      list.find((a) => a.id === "terminal")!.run();
      expect(args.onTerminal).toHaveBeenCalledOnce();
    }
  });
});

// @vitest-environment jsdom
import { act, fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { emptyState } from "~/apply";
import { createThreadStore, ThreadStoreContext } from "~/app/threadStore";
import { OpenThreadContext } from "~/lib/threadMentions";
import type { Item, Job, ThreadMeta, ThreadState } from "~/protocol";
import { render } from "~/test/harness";
import { threadTree } from "~/threadTree";

import { FindRevealProvider } from "./findReveal";
import { WorkCard } from "./WorkCard";
import { ThreadTreeContext } from "./workLine";

const shellCall = (id: string, over: Partial<Item> = {}): Item => ({
  id,
  kind: "tool",
  toolKind: "execute",
  title: `cmd ${id}`,
  status: "completed",
  input: { command: `cmd ${id}`, run_in_background: true },
  ...over,
});

const job = (over: Partial<Job> & { id: string }): Job => ({ depth: 0, kind: "shell", status: "running", usage: {}, ...over });

const state = (jobs: Job[]): ThreadState => ({ ...emptyState("s1"), jobs });

describe("a background shell's card", () => {
  it("shows the shell live, then settles to how it went: exit code and duration", () => {
    const now = Date.now();
    const store = createThreadStore(state([job({ id: "j1", toolCallId: "a", startedAt: now - 5_000, activity: "ok pkg/a" })]));
    render(
      <ThreadStoreContext.Provider value={store}>
        <WorkCard work="shell" items={[shellCall("a")]} />
      </ThreadStoreContext.Provider>,
    );
    expect(screen.getByText("cmd a")).toBeTruthy();
    expect(screen.getByText("running")).toBeTruthy();
    // What it is doing ticks in the Work view, not here.
    expect(screen.queryByText("ok pkg/a")).toBeNull();

    act(() =>
      store.set(
        state([
          job({
            id: "j1",
            toolCallId: "a",
            status: "failed",
            exitCode: 1,
            startedAt: now - 130_000,
            finishedAt: now,
          }),
        ]),
      ),
    );
    expect(screen.getByText("failed · exit 1 · 2m 10s")).toBeTruthy();
    expect(screen.queryByText("running")).toBeNull();
  });

  it("says a shell with a request waiting waits on you", () => {
    render(
      <ThreadStoreContext.Provider
        value={createThreadStore({
          ...state([job({ id: "j1", toolCallId: "a", startedAt: Date.now() })]),
          pendingPermissions: [{ requestId: "r1", jobId: "j1" } as ThreadState["pendingPermissions"][number]],
        })}
      >
        <WorkCard work="shell" items={[shellCall("a")]} />
      </ThreadStoreContext.Provider>,
    );
    expect(screen.getByText("waiting on you")).toBeTruthy();
  });

  it("reads a passed shell as passed, with how long it took", () => {
    const now = Date.now();
    render(
      <ThreadStoreContext.Provider
        value={createThreadStore(
          state([job({ id: "j1", toolCallId: "a", status: "completed", exitCode: 0, startedAt: now - 18_000, finishedAt: now })]),
        )}
      >
        <WorkCard work="shell" items={[shellCall("a")]} />
      </ThreadStoreContext.Provider>,
    );
    expect(screen.getByText("passed · 18s")).toBeTruthy();
  });

  it("says a live shell that has printed nothing for a long while is quiet", () => {
    const now = Date.now();
    render(
      <ThreadStoreContext.Provider
        value={createThreadStore(state([job({ id: "j1", toolCallId: "a", startedAt: now - 3_600_000, lastActivityAt: now - 34 * 60_000 })]))}
      >
        <WorkCard work="shell" items={[shellCall("a")]} />
      </ThreadStoreContext.Provider>,
    );
    expect(screen.getByText("quiet 34m")).toBeTruthy();
  });

  it("opens the Work panel on the shell tapped, or unfocused before its job lands", () => {
    const onOpen = vi.fn();
    render(
      <ThreadStoreContext.Provider value={createThreadStore(state([job({ id: "j1", toolCallId: "a" })]))}>
        <WorkCard work="shell" items={[shellCall("a"), shellCall("b", { status: "in_progress" })]} onOpenJobs={onOpen} />
      </ThreadStoreContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /^cmd a,/ }));
    expect(onOpen).toHaveBeenLastCalledWith("j1");
    fireEvent.click(screen.getByRole("button", { name: /^cmd b, starting/ }));
    expect(onOpen).toHaveBeenLastCalledWith(undefined);
  });
});

describe("the delegated threads card", () => {
  const delegateCall = (id: string, childId?: string, over: Partial<Item> = {}): Item => ({
    id,
    kind: "tool",
    toolKind: "other",
    title: "mcp__omniplex__delegate_task",
    status: childId ? "completed" : "in_progress",
    input: { title: `task ${id}` },
    content: childId ? [{ type: "text", text: `Started delegated thread ${childId} "x" on claude, mode default.` }] : undefined,
    ...over,
  });
  const child = (id: string, over: Partial<ThreadMeta> = {}): ThreadMeta => ({
    id,
    cwd: "/",
    harness: "claude",
    title: `#${id}`,
    createdAt: Date.now() - 60_000,
    updatedAt: 0,
    headSeq: 1,
    phase: "idle",
    position: 0,
    parentId: "s1",
    attention: "needs_prompt",
    ...over,
  });

  function mount(items: Item[], threads: ThreadMeta[], open = vi.fn()) {
    render(
      <ThreadStoreContext.Provider value={createThreadStore(state([]))}>
        <OpenThreadContext.Provider value={open}>
          <ThreadTreeContext.Provider value={threadTree([child("s1", { parentId: undefined }), ...threads])}>
            <WorkCard work="delegate" items={items} />
          </ThreadTreeContext.Provider>
        </OpenThreadContext.Provider>
      </ThreadStoreContext.Provider>,
    );
    return open;
  }
  const names = () =>
    within(screen.getByRole("list"))
      .getAllByRole("button")
      .map((b) => b.getAttribute("aria-label") ?? b.textContent);

  it("lists the first three children worst first, the rest behind a fold that opens in place", () => {
    mount(
      ["a", "b", "c", "d", "e"].map((id) => delegateCall(id, id)),
      [
        child("a"),
        child("b", { attention: "working" }),
        child("c", { attention: "needs_prompt", turnFailed: true, failSeq: 2, lastViewedSeq: 1 }),
        child("d", { attention: "needs_permission" }),
        child("e", { attention: "working" }),
      ],
    );
    expect(names()).toEqual(["#d, needs approval", "#c, failed", "#b, working", "+2 more · 1 running, 1 done"]);

    fireEvent.click(screen.getByRole("button", { name: "+2 more · 1 running, 1 done" }));
    expect(names()).toEqual(["#d, needs approval", "#c, failed", "#b, working", "#e, working", "#a, done"]);
  });

  it("opens the fold when a jump lands on a row in it", () => {
    const ids = ["a", "b", "c", "d"];
    render(
      <ThreadStoreContext.Provider value={createThreadStore(state([]))}>
        <FindRevealProvider value={{ id: "d" }}>
          <ThreadTreeContext.Provider value={threadTree(ids.map((id) => child(id)))}>
            <WorkCard work="delegate" items={ids.map((id) => delegateCall(id, id))} />
          </ThreadTreeContext.Provider>
        </FindRevealProvider>
      </ThreadStoreContext.Provider>,
    );
    expect(document.querySelector('[data-item-id="d"]')).toBeTruthy();
  });

  it("opens the child thread a row stands for", () => {
    const open = mount([delegateCall("a", "c1")], [child("c1", { attention: "working" })]);
    fireEvent.click(screen.getByRole("button", { name: "#c1, working" }));
    expect(open).toHaveBeenCalledWith("c1");
  });

  it("names a call's thread from its input until the thread exists", () => {
    mount([delegateCall("a")], []);
    expect(screen.getByText("task a")).toBeTruthy();
    expect(screen.getByText("starting…")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("counts a child that waits on threads it delegated as still running", () => {
    mount([delegateCall("a", "c1")], [child("c1"), child("g1", { parentId: "c1", attention: "working" })]);
    expect(screen.getByText("waiting on 1 thread")).toBeTruthy();
  });
});

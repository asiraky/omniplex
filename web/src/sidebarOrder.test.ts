import { describe, expect, it } from "vitest";

import { sectionRows, sidebarOrder, sidebarSections } from "./sidebarOrder";
import type { Agent, Project, ThreadMeta } from "~/protocol";

const project = (id: string, createdAt: number) =>
  ({ id, name: id, defaults: {}, folders: [], createdAt, updatedAt: 0 }) as unknown as Project;
const thread = (id: string, projectId: string | undefined, pinned?: boolean) =>
  ({ id, projectId, pinned, cwd: "/src/x" }) as ThreadMeta;
const ids = (list: ThreadMeta[]) => list.map((s) => s.id);
const view = (over: { hidden?: string[]; collapsed?: string[]; grouped?: boolean } = {}) => ({
  hidden: new Set(over.hidden),
  collapsed: new Set(over.collapsed),
  grouped: over.grouped ?? true,
});

// p1 is the newer project, so its group leads.
const projects = [project("p1", 2), project("p2", 1)];
// In the user's order, the way the server sends them.
const threads = [
  thread("a", "p2"),
  thread("b", "p1"),
  thread("c", "p2", true),
  thread("d", "p1"),
  thread("e", "p2"),
];

describe("sidebarOrder", () => {
  it("puts pinned first, then each project's rows under it, newest project first", () => {
    expect(ids(sidebarOrder(threads, projects, view()))).toEqual(["c", "b", "d", "a", "e"]);
  });

  it("keeps the user's order under Pinned when grouping is off", () => {
    expect(ids(sidebarOrder(threads, projects, view({ grouped: false })))).toEqual([
      "c",
      "a",
      "b",
      "d",
      "e",
    ]);
  });

  it("lists flat when only one project is left to group", () => {
    // p2 hidden, pinned thread and all: what is left is p1's, in list order.
    expect(ids(sidebarOrder(threads, projects, view({ hidden: ["p2"] })))).toEqual(["b", "d"]);
  });

  it("skips a folded group's rows, unless asked for them", () => {
    const folded = view({ collapsed: ["p1"] });
    expect(ids(sidebarOrder(threads, projects, folded))).toEqual(["c", "a", "e"]);
    expect(ids(sidebarOrder(threads, projects, folded, { includeCollapsed: true }))).toEqual([
      "c",
      "b",
      "d",
      "a",
      "e",
    ]);
  });

  it("folds Pinned, and the flat rest under it, by their own keys", () => {
    expect(ids(sidebarOrder(threads, projects, view({ collapsed: ["pinned"] })))).toEqual([
      "b",
      "d",
      "a",
      "e",
    ]);
    expect(
      ids(sidebarOrder(threads, projects, view({ grouped: false, collapsed: ["unpinned"] }))),
    ).toEqual(["c"]);
  });

  it("cannot fold the bare list: with nothing pinned it has no header", () => {
    const unpinned = threads.filter((s) => !s.pinned);
    expect(
      ids(sidebarOrder(unpinned, projects, view({ grouped: false, collapsed: ["unpinned"] }))),
    ).toEqual(["a", "b", "d", "e"]);
  });

  it("is empty when the filter hides everything", () => {
    expect(sidebarOrder(threads, projects, view({ hidden: ["p1", "p2"] }))).toEqual([]);
  });
  describe("assistant chats", () => {
    const withChats = [thread("x", undefined), ...threads, thread("y", undefined), thread("z", undefined, true)];
    const sections = (v = view()) =>
      sidebarSections(withChats, projects, v).map((s) => [s.key, ids(s.threads)]);

    it("get a section of their own under Pinned, grouped or not", () => {
      expect(sections()).toEqual([
        ["pinned", ["c", "z"]],
        ["assistant", ["x", "y"]],
        ["p1", ["b", "d"]],
        ["p2", ["a", "e"]],
      ]);
      expect(sections(view({ grouped: false }))).toEqual([
        ["pinned", ["c", "z"]],
        ["assistant", ["x", "y"]],
        ["unpinned", ["a", "b", "d", "e"]],
      ]);
    });

    it("stay out of the one-project count, so one project still lists flat", () => {
      expect(sections(view({ hidden: ["p2"] }))).toEqual([
        ["pinned", ["z"]],
        ["assistant", ["x", "y"]],
        ["unpinned", ["b", "d"]],
      ]);
    });

    it("fold by their own key, and are walked in the order shown", () => {
      expect(ids(sidebarOrder(withChats, projects, view({ collapsed: ["assistant"] })))).toEqual([
        "c", "z", "b", "d", "a", "e",
      ]);
      expect(ids(sidebarOrder(withChats, projects, view()))).toEqual([
        "c", "z", "x", "y", "b", "d", "a", "e",
      ]);
    });

    it("stand alone when they are all there is", () => {
      expect(sidebarSections([thread("x", undefined)], projects, view()).map((s) => s.key)).toEqual([
        "assistant",
      ]);
    });
  });

  it("walks past delegated threads under a listed parent, but not orphans", () => {
    const withChildren = [
      ...threads,
      { ...thread("b1", "p1"), parentId: "b" },
      { ...thread("b2", "p1"), parentId: "b1" },
      { ...thread("o", "p1"), parentId: "gone" },
    ];
    expect(ids(sidebarOrder(withChildren, projects, view()))).toEqual(["c", "b", "d", "o", "a", "e"]);
  });

  describe("agents", () => {
    const agent = (id: string, projectId: string) => ({ id, projectId, name: id }) as Agent;
    const agentThread = (id: string, projectId: string, agentId: string) =>
      ({ ...thread(id, projectId), agentId }) as ThreadMeta;
    const withAgentThreads = [...threads, agentThread("live", "p1", "ag1"), agentThread("old", "p2", "ag2")];
    const agents = [agent("ag1", "p1"), agent("ag2", "p2")];
    const sections = (list: ThreadMeta[], v = view(), as = agents) =>
      sidebarSections(list, projects, v, as).map((s) => [s.key, ids(s.threads), s.agents?.map((a) => a.id), s.projectId]);

    it("leave their threads out of the list and the keyboard's walk", () => {
      expect(ids(sidebarOrder(withAgentThreads, projects, view()))).toEqual(["c", "b", "d", "a", "e"]);
    });

    it("take what their threads delegated with them", () => {
      const delegated = [...withAgentThreads, { ...thread("kid", "p1"), parentId: "live" }];
      expect(ids(sidebarOrder(delegated, projects, view()))).toEqual(["c", "b", "d", "a", "e"]);
    });

    it("sit in their project's group, which exists for them alone", () => {
      expect(sections([thread("b", "p1"), thread("d", "p1")])).toEqual([
        ["p1", ["b", "d"], ["ag1"], "p1"],
        ["p2", [], ["ag2"], "p2"],
      ]);
    });

    it("are one section above the threads when the list is flat", () => {
      expect(sections(withAgentThreads, view({ grouped: false }))).toEqual([
        ["pinned", ["c"], undefined, undefined],
        ["agents", [], ["ag1", "ag2"], undefined],
        ["unpinned", ["a", "b", "d", "e"], undefined, undefined],
      ]);
    });

    it("name their project for the + when one project is all that shows", () => {
      expect(sections(withAgentThreads, view({ hidden: ["p2"] }))).toEqual([
        ["agents", [], ["ag1"], "p1"],
        ["unpinned", ["b", "d"], undefined, undefined],
      ]);
    });

    it("are hidden with their project", () => {
      expect(sections([], view({ hidden: ["p1", "p2"] }))).toEqual([]);
    });

    it("stay shown when their hidden project is the only one left", () => {
      const only = sidebarSections([], [projects[0]], view({ hidden: ["p1"] }), [agent("ag1", "p1")]);
      expect(only.flatMap((s) => s.agents?.map((a) => a.id) ?? [])).toEqual(["ag1"]);
    });

    describe("pinned", () => {
      const placed = (id: string, projectId: string, position: number, pinned?: boolean) =>
        ({ ...thread(id, projectId, pinned), position, createdAt: 0 }) as ThreadMeta;
      const placedAgent = (id: string, projectId: string, position: number, pinned?: boolean) =>
        ({ ...agent(id, projectId), position, createdAt: 0, pinned }) as Agent;
      const list = [placed("t1", "p1", 1, true), placed("t2", "p1", 3, true), placed("t3", "p1", 4), placed("t4", "p2", 5)];
      // In position order, as the server sends them.
      const mixed = [placedAgent("ag2", "p1", 0, true), placedAgent("ag1", "p1", 2, true), placedAgent("ag3", "p1", 6)];
      const pinnedRun = (v = view(), as = mixed, ts = list) =>
        sidebarSections(ts, projects, v, as)
          .find((s) => s.key === "pinned")
          ?.pinned?.map((r) => `${r.kind}:${r.id}`);

      it("join the pinned threads in Pinned, in one position order", () => {
        expect(pinnedRun()).toEqual(["agent:ag2", "thread:t1", "agent:ag1", "thread:t2"]);
        expect(pinnedRun(view({ grouped: false }))).toEqual(["agent:ag2", "thread:t1", "agent:ag1", "thread:t2"]);
        // The thread half alone, for the keyboard.
        expect(sidebarSections(list, projects, view(), mixed)[0].threads.map((s) => s.id)).toEqual(["t1", "t2"]);
      });

      it("leave the Agents section and their project's group", () => {
        expect(sections(list, view({ grouped: false }), mixed)).toEqual([
          ["pinned", ["t1", "t2"], undefined, undefined],
          ["agents", [], ["ag3"], "p1"],
          ["unpinned", ["t3", "t4"], undefined, undefined],
        ]);
        expect(sections(list, view(), mixed)).toEqual([
          ["pinned", ["t1", "t2"], undefined, undefined],
          ["p1", ["t3"], ["ag3"], "p1"],
          ["p2", ["t4"], [], "p2"],
        ]);
      });

      it("make no group for a project that has only a pinned agent", () => {
        const onlyAgent = [placed("t3", "p1", 4)];
        const agents = [placedAgent("ag9", "p2", 0, true)];
        expect(sections(onlyAgent, view(), agents).map((s) => s[0])).toEqual(["pinned", "unpinned"]);
      });

      it("still make a Pinned section with no pinned thread", () => {
        const unpinned = list.map((s) => ({ ...s, pinned: false }));
        expect(pinnedRun(view(), mixed, unpinned)).toEqual(["agent:ag2", "agent:ag1"]);
      });

      it("are hidden with their project", () => {
        const agents = [placedAgent("ag9", "p2", 0, true)];
        expect(pinnedRun(view({ hidden: ["p2"] }), agents)).toEqual(["thread:t1", "thread:t2"]);
        expect(pinnedRun(view({ hidden: ["p1"] }), agents)).toEqual(["agent:ag9"]);
      });

      it("never enter the keyboard's walk", () => {
        expect(ids(sidebarOrder(list, projects, view()))).toEqual(["t1", "t2", "t3", "t4"]);
        expect(
          ids(sectionRows(sidebarSections(list, projects, view(), mixed), new Set())),
        ).toEqual(["t1", "t2", "t3", "t4"]);
      });
    });
  });
});

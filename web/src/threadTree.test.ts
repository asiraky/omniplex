import { describe, expect, it } from "vitest";

import type { ThreadMeta } from "~/protocol";
import {
  askingUnder,
  childStatus,
  descendants,
  needsYouUnder,
  rowMarks,
  sidebarThreads,
  threadTree,
} from "./threadTree";

const t = (id: string, over: Partial<ThreadMeta> = {}) =>
  ({ id, title: id, createdAt: 0, ...over }) as ThreadMeta;
const ids = (list: { id: string }[]) => list.map((x) => x.id);

describe("sidebarThreads", () => {
  it("hides children at any depth under a listed parent, keeping order", () => {
    const list = [
      t("a"),
      t("child", { parentId: "a" }),
      t("b"),
      t("grandchild", { parentId: "child" }),
    ];
    expect(ids(sidebarThreads(list))).toEqual(["a", "b"]);
  });

  it("shows an orphan whose parent is gone as its own row", () => {
    const list = [t("a"), t("orphan", { parentId: "gone" })];
    expect(ids(sidebarThreads(list))).toEqual(["a", "orphan"]);
  });

  it("shows the topmost listed thread when the root has gone", () => {
    const list = [t("mid", { parentId: "gone" }), t("leaf", { parentId: "mid" })];
    expect(ids(sidebarThreads(list))).toEqual(["mid"]);
  });

  it("does not hide threads whose parent chain loops", () => {
    const list = [t("x", { parentId: "y" }), t("y", { parentId: "x" }), t("self", { parentId: "self" })];
    expect(ids(sidebarThreads(list))).toEqual(["x", "y", "self"]);
  });
});

describe("descendants", () => {
  it("lists every level, parents before their children, siblings oldest first", () => {
    const tree = threadTree([
      t("root"),
      t("late", { parentId: "root", createdAt: 2 }),
      t("early", { parentId: "root", createdAt: 1 }),
      t("deep", { parentId: "early" }),
      t("other"),
    ]);
    expect(descendants(tree, "root").map((d) => [d.thread.id, d.depth])).toEqual([
      ["early", 0],
      ["deep", 1],
      ["late", 0],
    ]);
  });

  it("terminates on a cycle", () => {
    const tree = threadTree([t("x", { parentId: "y" }), t("y", { parentId: "x" })]);
    expect(descendants(tree, "x").map((d) => d.thread.id)).toEqual(["y"]);
  });
});

describe("rowMarks", () => {
  const list = [
    t("p"),
    t("c", { parentId: "p" }),
    t("g", { parentId: "c", attention: "needs_answer" }),
    t("q"),
    t("qc", { parentId: "q", attention: "working" }),
  ];
  const tree = threadTree(list);

  it("marks the row holding the open thread, at any depth", () => {
    expect([...rowMarks(tree, "g").childActive]).toEqual(["p"]);
    expect([...rowMarks(tree, "p").childActive]).toEqual([]);
  });

  it("counts a failed turn only once the thread has stopped, and until its failure is read", () => {
    const failing = { parentId: "p", turnFailed: true, failSeq: 5, lastViewedSeq: 2 };
    const failed = threadTree([t("p"), t("c", failing)]);
    expect([...needsYouUnder(failed, "p")].map((x) => x.id)).toEqual(["c"]);
    const retrying = threadTree([t("p"), t("c", { ...failing, attention: "working" })]);
    expect([...needsYouUnder(retrying, "p")]).toEqual([]);
    // The same episode, still failing, after someone has looked.
    const seen = threadTree([t("p"), t("c", { ...failing, lastViewedSeq: 7 })]);
    expect([...needsYouUnder(seen, "p")]).toEqual([]);
  });

  it("counts a delegated thread that asked for the user, even while it works, until that is read", () => {
    const asking = { parentId: "p", attention: "working" as const, askSeq: 5, lastViewedSeq: 2 };
    expect([...needsYouUnder(threadTree([t("p"), t("c", asking)]), "p")].map((x) => x.id)).toEqual(["c"]);
    const seen = threadTree([t("p"), t("c", { ...asking, lastViewedSeq: 5 })]);
    expect([...needsYouUnder(seen, "p")]).toEqual([]);
  });

  it("does not count a closed thread whose last turn failed", () => {
    const closed = threadTree([t("p"), t("c", { parentId: "p", turnFailed: true, attention: "closed" })]);
    expect([...needsYouUnder(closed, "p")]).toEqual([]);
  });
});

describe("needsYouUnder", () => {
  it("names the thread that is asking, however deep, and not the ones between", () => {
    const tree = threadTree([
      t("p"),
      t("a", { parentId: "p", attention: "working" }),
      t("b", { parentId: "a", attention: "needs_prompt" }),
      t("g", { parentId: "b", attention: "needs_permission" }),
    ]);
    expect(ids(needsYouUnder(tree, "p"))).toEqual(["g"]);
    expect(ids(needsYouUnder(tree, "a"))).toEqual(["g"]);
  });

  it("finds nothing under a thread that delegated nothing, or no thread", () => {
    const tree = threadTree([t("p"), t("c", { parentId: "p", attention: "needs_permission" })]);
    expect(needsYouUnder(tree, "c")).toEqual([]);
    expect(needsYouUnder(tree, null)).toEqual([]);
  });
});

describe("childStatus", () => {
  it("names the state, falling back on the last turn's outcome", () => {
    expect(childStatus(t("a", { attention: "needs_permission" }))).toBe("Needs approval");
    expect(childStatus(t("a", { attention: "needs_answer" }))).toBe("Needs answer");
    expect(childStatus(t("a", { attention: "background" }))).toBe("Working");
    expect(childStatus(t("a", { attention: "closed" }))).toBe("Stopped");
    expect(childStatus(t("a", { turnFailed: true }))).toBe("Failed");
    expect(childStatus(t("a"))).toBe("Done");
  });
});

describe("askingUnder", () => {
  const tree = threadTree([
    t("root"),
    t("mid", { parentId: "root" }),
    t("deep", { parentId: "mid" }),
    t("other", { parentId: "root" }),
    // A parent chain that loops on itself.
    t("x", { parentId: "y" }),
    t("y", { parentId: "x" }),
  ]);

  it("goes to the first thread asking at or under the row, parents first", () => {
    expect(askingUnder(tree, [t("other"), t("deep")], "mid")).toBe("deep");
    expect(askingUnder(tree, [t("mid"), t("deep")], "mid")).toBe("mid");
  });

  it("stays on the row when nothing under it asks, a looping chain included", () => {
    expect(askingUnder(tree, [t("other"), t("x")], "mid")).toBe("mid");
    expect(askingUnder(tree, [], "mid")).toBe("mid");
  });
});

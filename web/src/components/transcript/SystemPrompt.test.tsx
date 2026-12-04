// @vitest-environment jsdom
import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { emptyState } from "~/apply";
import { createThreadStore, ThreadStoreContext } from "~/app/threadStore";
import { OpenThreadContext } from "~/lib/threadMentions";
import type { Item, ThreadMeta } from "~/protocol";
import { render } from "~/test/harness";
import { threadTree } from "~/threadTree";

import { Message } from "./Message";
import type { Recovered } from "./SystemPrompt";
import { ThreadTreeContext } from "./workLine";

const WAKE =
  "[Omniplex] Delegated threads finished.\n\nDelegated thread [@Webhook signature](omniplex-thread://c1) [completed]:\nAll green.";

const prompt = (over: Partial<Item>): Item => ({
  id: "prompt:t2",
  kind: "message",
  role: "user",
  turnId: "t2",
  text: WAKE,
  receivedAt: 1,
  ...over,
});

const meta = (over: Partial<ThreadMeta> & { id: string }) => ({ title: "", ...over }) as ThreadMeta;

function mount(
  item: Item,
  {
    open = vi.fn(),
    threads = [] as ThreadMeta[],
    recovered,
  }: { open?: (id: string) => void; threads?: ThreadMeta[]; recovered?: Recovered } = {},
) {
  const { container } = render(
    <ThreadStoreContext.Provider value={createThreadStore(emptyState("me"))}>
      <OpenThreadContext.Provider value={open}>
        <ThreadTreeContext.Provider value={threadTree(threads)}>
          <Message item={item} threadId="me" streaming={false} artefacts={[]} recovered={recovered} />
        </ThreadTreeContext.Provider>
      </OpenThreadContext.Provider>
    </ThreadStoreContext.Provider>,
  );
  return { open, bubble: () => container.querySelector("[data-msg-id]") };
}

describe("a prompt Omniplex sent", () => {
  it.each([
    ["scheduled", "Scheduled prompt"],
    ["task", "Background task reported back"],
    ["wakeup", "The agent started a turn on its own"],
    ["recovery", "The agent was asked to pick the work back up"],
    ["child_result", "Delegated threads reported back"],
  ] as const)("draws %s as a row saying what started the turn, not as the reader's bubble", (origin, line) => {
    const { bubble } = mount(prompt({ origin, text: "the full prompt" }));
    expect(screen.getByRole("button", { name: line })).toBeTruthy();
    expect(screen.queryByText("the full prompt")).toBeNull();
    expect(bubble()).toBeNull();
  });

  it("still draws a human's prompt as their bubble", () => {
    const { bubble } = mount(prompt({ text: "fix the build" }));
    expect(bubble()).not.toBeNull();
    expect(screen.getByText("fix the build")).toBeTruthy();
  });

  it("says why a recovered turn was picked back up, whoever asked", () => {
    mount(prompt({ text: "Continue" }), { recovered: "continue" });
    expect(screen.getByRole("button", { name: "Asked the agent to pick the work back up" })).toBeTruthy();
    expect(screen.queryByText("Continue")).toBeNull();
  });

  it("shows the full text on a tap, its thread links opening the threads", () => {
    const { open } = mount(prompt({ origin: "task", text: WAKE }));
    const toggle = screen.getByRole("button", { name: "Background task reported back" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText(/All green\./)).toBeTruthy();
    expect(screen.queryByText(/omniplex-thread/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open thread Webhook signature" }));
    expect(open).toHaveBeenCalledWith("c1");
    fireEvent.click(toggle);
    expect(screen.queryByText(/All green\./)).toBeNull();
  });
});

describe("a delegated thread's result", () => {
  const reported = [
    { id: "c1", title: "#786 Webhook signature covers timestamp", status: "completed" },
    { id: "c2", title: "#787 Retry budget", status: "failed" },
    { id: "c3", title: "#788 Flaky test", status: "needs answer" },
  ];

  it("lists each thread with its status, each opening its own thread", () => {
    const { open } = mount(prompt({ origin: "child_result", threads: reported }));
    const lines = screen.getAllByRole("listitem").map((li) => li.textContent);
    expect(lines).toEqual([
      "#786 Webhook signature covers timestamp· finished",
      "#787 Retry budget· failed",
      "#788 Flaky test· needs answer",
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Open thread #787 Retry budget" }));
    expect(open).toHaveBeenLastCalledWith("c2");
    fireEvent.click(screen.getByRole("button", { name: "Open thread #788 Flaky test" }));
    expect(open).toHaveBeenLastCalledWith("c3");
  });

  it("shows a scheduled prompt's pictures with its words once opened", () => {
    mount(prompt({ origin: "scheduled", text: "check this", images: [{ id: "img1", mediaType: "image/png" }] }));
    expect(screen.queryByAltText("Attachment")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Scheduled prompt" }));
    expect(screen.getByAltText("Attachment")).toBeTruthy();
    expect(screen.getByText("check this")).toBeTruthy();
  });

  it("opens a wake's full report on a tap, keeping its thread lines", () => {
    mount(prompt({ origin: "child_result", threads: reported.slice(0, 1), text: "the whole report" }));
    expect(screen.queryByText("the whole report")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Delegated thread reported back" }));
    expect(screen.getByText("the whole report")).toBeTruthy();
    expect(screen.getByRole("listitem").textContent).toContain("finished");
  });

  it("falls back to one line when the log names no threads", () => {
    mount(prompt({ origin: "child_result" }));
    expect(screen.getByRole("button", { name: "Delegated threads reported back" })).toBeTruthy();
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);
  });
});

describe("a parent's brief", () => {
  it("reads in full, marked as the parent's, linking back to it", () => {
    const { open, bubble } = mount(prompt({ origin: "kickoff", text: "Fix the webhook signature" }), {
      threads: [meta({ id: "me", parentId: "dad" }), meta({ id: "dad", title: "Backlog" })],
    });
    expect(screen.getByText("Fix the webhook signature")).toBeTruthy();
    expect(bubble()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open thread Backlog" }));
    expect(open).toHaveBeenCalledWith("dad");
  });

  it("says an agent's first message was sent automatically", () => {
    mount(prompt({ origin: "kickoff", text: "Start the day" }), { threads: [meta({ id: "me" })] });
    expect(screen.getByText("Start the day")).toBeTruthy();
    expect(screen.getByText("Sent automatically")).toBeTruthy();
  });
});

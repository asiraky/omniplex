// @vitest-environment jsdom
import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { emptyState } from "~/apply";
import { createThreadStore, ThreadStoreContext } from "~/app/threadStore";
import { OpenThreadContext } from "~/lib/threadMentions";
import type { Item } from "~/protocol";
import { sendRow, type LocalSend } from "~/rows";
import { render } from "~/test/harness";

import { UserMessage } from "./UserMessage";

const said = (text: string): Item => ({ id: "u1", kind: "message", role: "user", text, receivedAt: 1 });

function mount(text: string, open: ((id: string) => void) | null) {
  render(
    <ThreadStoreContext.Provider value={createThreadStore(emptyState("s1"))}>
      <OpenThreadContext.Provider value={open}>
        <UserMessage item={said(text)} threadId="s1" artefacts={[]} />
      </OpenThreadContext.Provider>
    </ThreadStoreContext.Provider>,
  );
}

describe("UserMessage thread links", () => {
  it("shows mentioned threads as pills that open them, not as raw links", () => {
    const open = vi.fn();
    mount("read these\n\n[@Plan \\[v2\\]](omniplex-thread://t1)", open);
    expect(screen.queryByText(/omniplex-thread/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open thread Plan [v2]" }));
    expect(open).toHaveBeenCalledWith("t1");
  });

  it("shows a pill it cannot open where nothing opens threads", () => {
    mount("[@Plan](omniplex-thread://t1)", null);
    expect(screen.queryByRole("button", { name: /Open thread/ })).toBeNull();
    expect(screen.getByText("Plan")).toBeTruthy();
  });
});

describe("UserMessage taking a send over from another view", () => {
  it("carries on the bubble's fade and the Sending label's wait from where another view drew it", () => {
    let now = 5_000;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const s: LocalSend = { commandId: "c-first", text: "hi", attachments: [], status: "pending" };
    const draw = () =>
      render(
        <ThreadStoreContext.Provider value={createThreadStore(emptyState("s1"))}>
          <UserMessage item={sendRow(s).item} sent={s} threadId="s1" artefacts={[]} />
        </ThreadStoreContext.Provider>,
      );
    const bubble = () => screen.getByText("hi").closest<HTMLElement>("[data-msg-id]")!;
    const label = () => screen.getByText("Sending…");

    draw().unmount();
    now += 300;
    draw();
    expect(bubble().style.animationDelay).toBe("-300ms");
    // What is left of its wait.
    expect(label().getAttribute("style")).toContain("ease-out 500ms both");
    clock.mockRestore();
  });
});

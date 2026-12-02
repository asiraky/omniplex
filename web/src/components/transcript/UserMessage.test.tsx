// @vitest-environment jsdom
import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { emptyState } from "~/apply";
import { createThreadStore, ThreadStoreContext } from "~/app/threadStore";
import { OpenThreadContext } from "~/lib/threadMentions";
import type { Item } from "~/protocol";
import { sendRow, type LocalSend } from "~/rows";
import { render, wrap } from "~/test/harness";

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
  const send = (commandId: string): LocalSend => ({ commandId, text: "hi", attachments: [], status: "pending" });
  const bubble = (text = "hi") => screen.getByText(text).closest("[data-msg-id]")!;
  const draw = (props: { item: Item; sent?: LocalSend }) =>
    render(
      <ThreadStoreContext.Provider value={createThreadStore(emptyState("s1"))}>
        <UserMessage {...props} threadId="s1" artefacts={[]} />
      </ThreadStoreContext.Provider>,
    );

  it("fades in where it is first drawn, and not again in the view that takes it over", () => {
    const s = send("c-first");
    const first = draw({ item: sendRow(s).item, sent: s });
    expect(bubble().classList.contains("fade-in")).toBe(true);
    first.unmount();

    const next = draw({ item: sendRow(s).item, sent: s });
    expect(bubble().classList.contains("fade-in")).toBe(false);
    next.unmount();

    // The server's copy, in the thread's own transcript.
    draw({ item: { ...said("hi"), id: "srv", commandId: "c-first" } });
    expect(bubble().classList.contains("fade-in")).toBe(false);
  });

  it("fades in a send it has not drawn before", () => {
    draw({ item: sendRow(send("c-a")).item, sent: send("c-a") });
    const other = send("c-b");
    draw({ item: { ...sendRow(other).item, text: "other" }, sent: other });
    expect(bubble("other").classList.contains("fade-in")).toBe(true);
  });

  it("fades in again once the server's copy has taken the send over in place", () => {
    const s = send("c-landed");
    const view = draw({ item: sendRow(s).item, sent: s });
    view.rerender(
      wrap(
        <ThreadStoreContext.Provider value={createThreadStore(emptyState("s1"))}>
          <UserMessage item={{ ...said("hi"), id: "srv", commandId: "c-landed" }} threadId="s1" artefacts={[]} />
        </ThreadStoreContext.Provider>,
      ),
    );
    view.unmount();

    // Reopening the thread later draws it like any other message.
    draw({ item: { ...said("hi"), id: "srv", commandId: "c-landed" } });
    expect(bubble().classList.contains("fade-in")).toBe(true);
  });
});

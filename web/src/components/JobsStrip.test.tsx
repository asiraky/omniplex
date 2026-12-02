// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { emptyState } from "~/apply";
import { createThreadStore, ThreadStoreContext } from "~/app/threadStore";
import type { WorkRollup } from "~/lib/work";
import type { ThreadMeta } from "~/protocol";
import { render, viewport } from "~/test/harness";

import { JobsStrip } from "./JobsStrip";

const thread = (id: string, over: Partial<ThreadMeta> = {}) =>
  ({ id, title: `Thread ${id}`, createdAt: 0, ...over }) as ThreadMeta;

const NONE: WorkRollup = { running: 0, watching: 0, needsYou: 0, failed: 0 };
const roll = (over: Partial<WorkRollup>): WorkRollup => ({ ...NONE, ...over });

function mount(props: Partial<React.ComponentProps<typeof JobsStrip>> = {}) {
  const onOpen = vi.fn();
  const onOpenWaiting = vi.fn();
  render(
    <ThreadStoreContext.Provider value={createThreadStore(emptyState("s1"))}>
      <JobsStrip rollup={NONE} onOpen={onOpen} onOpenWaiting={onOpenWaiting} needsYou={[]} {...props} />
    </ThreadStoreContext.Provider>,
  );
  return { onOpen, onOpenWaiting };
}

// The segments as read, the pill's own "Open work" left out.
const segments = () =>
  screen
    .getAllByRole("button")
    .map((b) => b.textContent)
    .filter((t) => t);

// Radix opens its menus on pointerdown, not click.
function openMenu(name: string) {
  fireEvent.pointerDown(screen.getByRole("button", { name }), { button: 0, ctrlKey: false });
}

describe("JobsStrip", () => {
  it("stays away with no work", () => {
    mount();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("says the worst first: needs you, failed, running, watching", () => {
    mount({
      rollup: roll({ running: 4, watching: 2, needsYou: 1, failed: 3 }),
      needsYou: [thread("c", { attention: "needs_permission" })],
    });
    expect(segments()).toEqual(["1 needs you", "3 failed", "4 running", "2 watching"]);
  });

  it("leaves out what is not there", () => {
    mount({ rollup: roll({ failed: 1, watching: 2 }) });
    expect(segments()).toEqual(["1 failed", "2 watching"]);
  });

  it("drops watching on a phone when there is anything else to say", () => {
    viewport("phone");
    mount({ rollup: roll({ running: 1, watching: 2 }) });
    expect(segments()).toEqual(["1 running"]);
  });

  it("keeps watching on a phone when it is all there is", () => {
    viewport("phone");
    mount({ rollup: roll({ watching: 2 }) });
    expect(segments()).toEqual(["2 watching"]);
  });

  it("opens the Work view at the section a segment names", () => {
    const { onOpen, onOpenWaiting } = mount({ rollup: roll({ failed: 1, running: 2 }) });
    fireEvent.click(screen.getByRole("button", { name: "1 failed" }));
    expect(onOpen).toHaveBeenLastCalledWith("failed");
    fireEvent.click(screen.getByRole("button", { name: "2 running" }));
    expect(onOpen).toHaveBeenLastCalledWith("running");
    fireEvent.click(screen.getByRole("button", { name: "Open work" }));
    expect(onOpen).toHaveBeenLastCalledWith();
    expect(onOpenWaiting).not.toHaveBeenCalled();
  });

  it("goes straight to the one thread waiting, not the Work view", () => {
    const { onOpen, onOpenWaiting } = mount({
      rollup: roll({ needsYou: 1, running: 2 }),
      needsYou: [thread("c", { attention: "needs_permission" })],
    });
    fireEvent.click(screen.getByRole("button", { name: "1 needs you" }));
    expect(onOpenWaiting).toHaveBeenCalledWith("c");
    expect(onOpen).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("opens the Work view's Needs you when this thread asks too", () => {
    const { onOpen, onOpenWaiting } = mount({
      rollup: roll({ needsYou: 3 }),
      needsYou: [thread("a", { attention: "needs_permission" }), thread("b", { attention: "needs_permission" })],
    });
    fireEvent.click(screen.getByRole("button", { name: "3 needs you" }));
    expect(onOpen).toHaveBeenCalledWith("needsYou");
    expect(onOpenWaiting).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("opens the Work view's Needs you when only this thread asks", () => {
    const { onOpen } = mount({ rollup: roll({ needsYou: 1 }) });
    fireEvent.click(screen.getByRole("button", { name: "1 needs you" }));
    expect(onOpen).toHaveBeenCalledWith("needsYou");
  });

  it("lists only the waiting threads when several wait, and goes to the one picked", async () => {
    const { onOpen, onOpenWaiting } = mount({
      rollup: roll({ needsYou: 3, running: 5 }),
      needsYou: [
        thread("a", { attention: "needs_permission" }),
        thread("b", { attention: "needs_answer", title: "" }),
        thread("c", { attention: "failed" }),
      ],
    });
    openMenu("3 needs you");
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((i) => i.textContent)).toEqual([
      "Thread aNeeds approval",
      "UntitledNeeds answer",
      "Thread cFailed",
      "All work",
    ]);
    fireEvent.click(items[1]);
    await waitFor(() => expect(onOpenWaiting).toHaveBeenCalledWith("b"));
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("keeps the Work view a tap away from the list", async () => {
    const { onOpen, onOpenWaiting } = mount({
      rollup: roll({ needsYou: 2 }),
      needsYou: [thread("a", { attention: "needs_permission" }), thread("b", { attention: "needs_permission" })],
    });
    openMenu("2 needs you");
    fireEvent.click(await screen.findByRole("menuitem", { name: "All work" }));
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith("needsYou"));
    expect(onOpenWaiting).not.toHaveBeenCalled();
  });

  it("leaves focus where the pick put it, not back on the pill", async () => {
    const card = document.createElement("button");
    document.body.append(card);
    mount({
      rollup: roll({ needsYou: 2 }),
      onOpenWaiting: () => card.focus(),
      needsYou: [thread("a", { attention: "needs_permission" }), thread("b", { attention: "needs_permission" })],
    });
    openMenu("2 needs you");
    fireEvent.click((await screen.findAllByRole("menuitem"))[0]);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(card);
    card.remove();
  });
});

// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { emptyState } from "~/apply";
import { createThreadStore, ThreadStoreContext } from "~/app/threadStore";
import type { ThreadMeta } from "~/protocol";
import { render } from "~/test/harness";

import { JobsStrip } from "./JobsStrip";

const thread = (id: string, over: Partial<ThreadMeta> = {}) =>
  ({ id, title: `Thread ${id}`, createdAt: 0, ...over }) as ThreadMeta;

function mount(props: Partial<React.ComponentProps<typeof JobsStrip>> = {}) {
  const onOpen = vi.fn();
  const onOpenWaiting = vi.fn();
  render(
    <ThreadStoreContext.Provider value={createThreadStore(emptyState("s1"))}>
      <JobsStrip onOpen={onOpen} onOpenWaiting={onOpenWaiting} needsYou={[]} {...props} />
    </ThreadStoreContext.Provider>,
  );
  return { onOpen, onOpenWaiting };
}

// Radix opens its menus on pointerdown, not click.
function openMenu(name: string) {
  fireEvent.pointerDown(screen.getByRole("button", { name }), { button: 0, ctrlKey: false });
}

describe("JobsStrip", () => {
  it("stays away with no jobs and nothing delegated", () => {
    mount();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("opens the jobs panel while nothing waits on the user", () => {
    const { onOpen, onOpenWaiting } = mount({ delegatedLive: 2 });
    fireEvent.click(screen.getByRole("button", { name: "2 threads" }));
    expect(onOpen).toHaveBeenCalled();
    expect(onOpenWaiting).not.toHaveBeenCalled();
  });

  it("goes straight to the one thread waiting, not the panel", () => {
    const { onOpen, onOpenWaiting } = mount({
      delegatedLive: 2,
      needsYou: [thread("c", { attention: "needs_permission" })],
    });
    fireEvent.click(screen.getByRole("button", { name: "1 thread needs you, 2 threads" }));
    expect(onOpenWaiting).toHaveBeenCalledWith("c");
    expect(onOpen).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("lists only the waiting threads when several wait, and goes to the one picked", async () => {
    const { onOpen, onOpenWaiting } = mount({
      delegatedLive: 5,
      needsYou: [
        thread("a", { attention: "needs_permission" }),
        thread("b", { attention: "needs_answer", title: "" }),
        thread("c", { attention: "failed" }),
      ],
    });
    openMenu("3 threads need you, 5 threads");
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((i) => i.textContent)).toEqual([
      "Thread aNeeds approval",
      "UntitledNeeds answer",
      "Thread cFailed",
      "All jobs",
    ]);
    fireEvent.click(items[1]);
    await waitFor(() => expect(onOpenWaiting).toHaveBeenCalledWith("b"));
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("keeps the jobs panel a tap away from the list", async () => {
    const { onOpen, onOpenWaiting } = mount({
      needsYou: [thread("a", { attention: "needs_permission" }), thread("b", { attention: "needs_permission" })],
    });
    openMenu("2 threads need you");
    fireEvent.click(await screen.findByRole("menuitem", { name: "All jobs" }));
    await waitFor(() => expect(onOpen).toHaveBeenCalled());
    expect(onOpenWaiting).not.toHaveBeenCalled();
  });

  it("leaves focus where the pick put it, not back on the pill", async () => {
    const card = document.createElement("button");
    document.body.append(card);
    mount({
      onOpenWaiting: () => card.focus(),
      needsYou: [thread("a", { attention: "needs_permission" }), thread("b", { attention: "needs_permission" })],
    });
    openMenu("2 threads need you");
    fireEvent.click((await screen.findAllByRole("menuitem"))[0]);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(card);
    card.remove();
  });
});

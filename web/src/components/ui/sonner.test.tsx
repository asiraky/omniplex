// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { render } from "~/test/harness";
import { Sheet, SheetContent, SheetTitle } from "./sheet";
import { Toaster } from "./sonner";

/** Select all of an element's text, as a drag across it would. */
function select(el: Element) {
  const range = document.createRange();
  range.selectNodeContents(el);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
}

const selected = () => window.getSelection()?.toString() ?? "";

async function raise() {
  render(
    <>
      <p>a line of transcript</p>
      <Toaster />
    </>,
  );
  act(() => {
    toast.success("Thread finished", {
      id: "t",
      description: "Fix the toast",
      action: { label: "Open thread", onClick: () => {} },
    });
  });
  return screen.findByText("Thread finished");
}

// jsdom has no pointer capture; sonner takes it on every press of a toast.
beforeAll(() => {
  Element.prototype.setPointerCapture = () => {};
});

afterEach(() => {
  act(() => {
    toast.dismiss();
  });
  window.getSelection()?.removeAllRanges();
  vi.useRealTimers();
});

/** A tap: Radix decides an outside press on the click that ends it. */
function press(el: Element) {
  fireEvent.pointerDown(el, { button: 0 });
  fireEvent.pointerUp(el, { button: 0 });
  fireEvent.click(el, { button: 0 });
}

/**
 * Drag a pointer from the element's origin through each [dx, dy], a slow
 * 200ms apart: slow enough that sonner's flick-velocity rule never fires, so
 * only the distance travelled along the swipe's axis can dismiss.
 */
function drag(el: Element, path: [number, number][]) {
  vi.useFakeTimers({ toFake: ["Date"] });
  const at = (dx: number, dy: number) => ({ pointerId: 1, button: 0, clientX: 100 + dx, clientY: 100 + dy });
  fireEvent.pointerDown(el, at(0, 0));
  let last: [number, number] = [0, 0];
  for (const [dx, dy] of path) {
    vi.advanceTimersByTime(200);
    fireEvent.pointerMove(el, at(dx, dy));
    last = [dx, dy];
  }
  fireEvent.pointerUp(el, at(...last));
}

describe("Toaster", () => {
  it("clears a selection elsewhere on the page when a toast is pressed, so the drag is not ignored", async () => {
    const title = await raise();
    select(screen.getByText("a line of transcript"));

    fireEvent.pointerDown(title);

    expect(selected()).toBe("");
  });

  it("leaves the selection alone for a press on one of the toast's buttons", async () => {
    await raise();
    select(screen.getByText("a line of transcript"));

    fireEvent.pointerDown(screen.getByRole("button", { name: "Open thread" }));

    expect(selected()).toBe("a line of transcript");
  });

  it("leaves the selection alone for a press outside any toast", async () => {
    await raise();
    const line = screen.getByText("a line of transcript");
    select(line);

    fireEvent.pointerDown(line);

    expect(selected()).toBe("a line of transcript");
  });

  it("dismisses a slow swipe up that starts with a sideways wobble", async () => {
    const title = await raise();

    drag(title, [
      [2, 0],
      [3, -20],
      [3, -40],
      [3, -60],
    ]);

    await waitFor(() => expect(screen.queryByText("Thread finished")).toBeNull());
  });

  it("does not dismiss a press that barely moves", async () => {
    const title = await raise();

    drag(title, [
      [2, 0],
      [4, -3],
    ]);

    expect(screen.getByText("Thread finished")).toBeTruthy();
  });

  it("keeps an open sheet open when a toast over it is pressed", async () => {
    const onOpenChange = vi.fn();
    render(
      <>
        <Sheet open onOpenChange={onOpenChange}>
          <SheetContent>
            <SheetTitle>Threads</SheetTitle>
          </SheetContent>
        </Sheet>
        <p>behind the sheet</p>
        <Toaster />
      </>,
    );
    act(() => {
      toast.success("Thread finished", { id: "t" });
    });
    const title = await screen.findByText("Thread finished");

    press(title);
    expect(onOpenChange).not.toHaveBeenCalled();

    // The same press anywhere else outside it still closes it.
    press(screen.getByText("behind the sheet"));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

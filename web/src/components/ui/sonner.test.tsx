// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { render } from "~/test/harness";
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
});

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

  it("takes the toast down from its close button", async () => {
    await raise();

    fireEvent.click(screen.getByRole("button", { name: "Close toast" }));

    await waitFor(() => expect(screen.queryByText("Thread finished")).toBeNull());
  });
});

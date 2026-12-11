// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { dragColumnEdge } from "~/lib/columnDrag";

function setup() {
  const onMove = vi.fn();
  const onEnd = vi.fn();
  render(<div role="separator" onPointerDown={(e) => dragColumnEdge(e, onMove, onEnd)} />);
  return { handle: screen.getByRole("separator"), onMove, onEnd };
}

const dragging = () => "columnDrag" in document.documentElement.dataset;

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.columnDrag;
});

describe("dragColumnEdge", () => {
  it("reports the pointer's x until it is released, with iframes off meanwhile", () => {
    const { handle, onMove, onEnd } = setup();
    fireEvent.pointerDown(handle, { pointerId: 1, isPrimary: true, button: 0, clientX: 500 });
    expect(dragging()).toBe(true);

    fireEvent.pointerMove(window, { pointerId: 1, clientX: 420 });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 610 });
    expect(onMove.mock.calls).toEqual([[420], [610]]);
    expect(onEnd).not.toHaveBeenCalled();

    fireEvent.pointerUp(window, { pointerId: 1, clientX: 610 });
    expect(onEnd).toHaveBeenCalledOnce();
    expect(dragging()).toBe(false);

    fireEvent.pointerMove(window, { pointerId: 1, clientX: 300 });
    expect(onMove).toHaveBeenCalledTimes(2);
  });

  it("captures the pointer on the handle", () => {
    const { handle } = setup();
    const capture = vi.fn();
    handle.setPointerCapture = capture;
    fireEvent.pointerDown(handle, { pointerId: 7, isPrimary: true, button: 0 });
    expect(capture).toHaveBeenCalledWith(7);
    fireEvent.pointerUp(window, { pointerId: 7 });
  });

  it("still drags when the pointer cannot be captured", () => {
    const { handle, onMove } = setup();
    handle.setPointerCapture = () => {
      throw new DOMException("gone", "NotFoundError");
    };
    fireEvent.pointerDown(handle, { pointerId: 1, isPrimary: true, button: 0 });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 400 });
    expect(onMove).toHaveBeenCalledWith(400);
    fireEvent.pointerUp(window, { pointerId: 1 });
  });

  it("ignores a second pointer, and ends on the first one's cancel", () => {
    const { handle, onMove, onEnd } = setup();
    fireEvent.pointerDown(handle, { pointerId: 1, isPrimary: true, button: 0 });
    fireEvent.pointerMove(window, { pointerId: 2, clientX: 100 });
    fireEvent.pointerUp(window, { pointerId: 2 });
    expect(onMove).not.toHaveBeenCalled();
    expect(onEnd).not.toHaveBeenCalled();

    fireEvent.pointerCancel(window, { pointerId: 1 });
    expect(onEnd).toHaveBeenCalledOnce();
    expect(dragging()).toBe(false);
  });

  it("ends when the handle loses the pointer without a release", () => {
    const { handle, onMove, onEnd } = setup();
    fireEvent.pointerDown(handle, { pointerId: 1, isPrimary: true, button: 0 });
    fireEvent.lostPointerCapture(handle, { pointerId: 1 });
    expect(onEnd).toHaveBeenCalledOnce();
    expect(dragging()).toBe(false);

    fireEvent.pointerMove(window, { pointerId: 1, clientX: 400 });
    fireEvent.pointerUp(window, { pointerId: 1 });
    expect(onMove).not.toHaveBeenCalled();
    expect(onEnd).toHaveBeenCalledOnce();
  });

  it("does not start for a second finger", () => {
    const { handle, onMove } = setup();
    fireEvent.pointerDown(handle, { pointerId: 2, isPrimary: false, button: 0, pointerType: "touch" });
    expect(dragging()).toBe(false);
    fireEvent.pointerMove(window, { pointerId: 2, clientX: 400 });
    expect(onMove).not.toHaveBeenCalled();
  });

  it("does not start for a button other than the primary", () => {
    const { handle, onMove } = setup();
    fireEvent.pointerDown(handle, { pointerId: 1, isPrimary: true, button: 2 });
    expect(dragging()).toBe(false);
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 400 });
    expect(onMove).not.toHaveBeenCalled();
  });
});

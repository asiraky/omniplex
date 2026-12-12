// @vitest-environment jsdom
import { act, fireEvent, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { render } from "~/test/harness";

import { SortableRows } from "./SortableRows";

// Held by the test, as a slow download would be.
const { arrived, arrive, beginDrag } = vi.hoisted(() => {
  let arrive!: () => void;
  const arrived = new Promise<void>((r) => (arrive = r));
  return { arrived, arrive, beginDrag: vi.fn() };
});
vi.mock("./dragSession", async () => {
  await arrived;
  return { beginDrag };
});

const rows = ["a", "b"].map((id, position) => ({ id, position, createdAt: 0 }));

it("says it is waiting when the handle is pressed too early, and drags once it can", async () => {
  render(
    <SortableRows rows={rows} enabled onReorder={() => {}}>
      {(row, drag) => (
        <div data-testid={`row-${row.id}`} onPointerDown={(e) => drag?.onRowPointerDown(e, row.id)}>
          <button onPointerDown={(e) => (e.stopPropagation(), drag?.onHandlePointerDown(e, row.id))}>
            move {row.id}
          </button>
        </div>
      )}
    </SortableRows>,
  );
  // A press on the row is also how it is opened, so it stays quiet.
  fireEvent.pointerDown(screen.getByTestId("row-a"), { button: 0 });
  expect(screen.queryByRole("status")).toBeNull();

  fireEvent.pointerDown(screen.getByText("move a"), { button: 0 });
  expect(screen.getByRole("status")).toBeTruthy();

  await act(async () => {
    arrive();
    await vi.dynamicImportSettled();
  });
  expect(screen.queryByRole("status")).toBeNull();
  expect(beginDrag).not.toHaveBeenCalled();
  fireEvent.pointerDown(screen.getByText("move b"), { button: 0 });
  expect(beginDrag).toHaveBeenCalledOnce();
});

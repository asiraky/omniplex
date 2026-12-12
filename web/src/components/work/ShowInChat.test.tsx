// @vitest-environment jsdom
import { act, fireEvent, screen } from "@testing-library/react";
import { useState } from "react";
import { expect, it, vi } from "vitest";

import type { WorkNode } from "~/lib/work";
import { render } from "~/test/harness";

import { ShowInChat } from "./ShowInChat";

// Held by the test, as a slow download would be.
const { arrived, arrive, showInChat } = vi.hoisted(() => {
  let arrive!: () => void;
  const arrived = new Promise<void>((r) => (arrive = r));
  return { arrived, arrive, showInChat: vi.fn() };
});
vi.mock("./showInChat", async () => {
  await arrived;
  return { showInChat };
});

const first = { id: "first" } as WorkNode;
const second = { id: "second" } as WorkNode;
const getState = () => null;

function Host() {
  const [node, setNode] = useState<WorkNode | null>(null);
  return (
    <>
      <button onClick={() => setNode(first)}>first</button>
      <button onClick={() => setNode(second)}>second</button>
      <ShowInChat threadId="t1" node={node} getState={getState} onDone={() => setNode(null)} />
    </>
  );
}

it("answers at once, then shows only what was last asked for, once", async () => {
  render(<Host />);
  expect(screen.queryByRole("status")).toBeNull();
  fireEvent.click(screen.getByText("first"));
  expect(screen.getByRole("status")).toBeTruthy();

  // Closed, it is forgotten.
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(screen.queryByRole("status")).toBeNull();

  fireEvent.click(screen.getByText("first"));
  fireEvent.click(screen.getByText("second"));
  fireEvent.click(screen.getByText("second"));
  await act(async () => {
    arrive();
    await vi.dynamicImportSettled();
  });
  expect(screen.queryByRole("status")).toBeNull();
  expect(showInChat.mock.calls).toEqual([["t1", null, second]]);

  fireEvent.click(screen.getByText("first"));
  expect(showInChat).toHaveBeenLastCalledWith("t1", null, first);
});

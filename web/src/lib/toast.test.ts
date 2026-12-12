import { expect, it, vi } from "vitest";

import { sonner, toast } from "./toast";

const link = vi.hoisted(() => ({ up: false, error: vi.fn(), info: vi.fn() }));
vi.mock("~/components/ui/sonner", () => {
  if (!link.up) throw new Error("offline");
  return { toast: { error: link.error, info: link.info } };
});

it("holds toasts raised while the library could not be fetched until it can, then raises each once", async () => {
  toast.error("first");
  await sonner.load();
  link.up = true;
  toast.info("second");
  await sonner.load();
  toast.info("third");
  expect(link.error.mock.calls).toEqual([["first"]]);
  expect(link.info.mock.calls).toEqual([["second"], ["third"]]);
});

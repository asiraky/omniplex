// @vitest-environment jsdom
import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { toast } from "~/lib/toast";
import type { ScheduledPrompt } from "~/protocol";
import { render } from "~/test/harness";

import { scheduleLine, Schedules } from "./Schedules";

const NOW = Date.UTC(2026, 11, 4, 10, 0);

const schedule = (over: Partial<ScheduledPrompt>): ScheduledPrompt => ({
  id: "s1",
  revision: 1,
  prompt: "check the deploy\nand say if it broke",
  dueAt: NOW + 2 * 3_600_000,
  timeZone: "UTC",
  model: "",
  mode: "default",
  effort: "",
  serviceTier: "",
  status: "pending",
  ...over,
});

afterEach(() => vi.useRealTimers());

function mount(schedules: ScheduledPrompt[], disabled = false) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  const on = { onEdit: vi.fn(), onRun: vi.fn(async () => {}), onOpenThread: vi.fn() };
  render(<Schedules schedules={schedules} disabled={disabled} phone={false} {...on} />);
  return on;
}

const press = (name: string) => act(async () => void fireEvent.click(screen.getByRole("button", { name })));
const unfold = (name: RegExp) => fireEvent.click(screen.getByRole("button", { name }));

describe("scheduleLine", () => {
  it("says when a one-off goes and how far off that is", () => {
    expect(scheduleLine(schedule({ dueAt: NOW + 5 * 60_000 }), NOW)).toMatch(/ · in 5 min$/);
    expect(scheduleLine(schedule({}), NOW)).toMatch(/ · in 2 h$/);
    expect(scheduleLine(schedule({ dueAt: NOW + 72 * 3_600_000 }), NOW)).toMatch(/ · in 3 days$/);
  });

  it("says how a repeating one repeats and when it is next, whatever its last run did", () => {
    const line = scheduleLine(schedule({ cron: "0 9 * * 1-5", lastOutcome: "failed", lastFiredAt: 1 }), NOW);
    expect(line).toMatch(/ · next /);
    expect(line).not.toMatch(/failed/i);
  });

  it("says a one-off was missed, or is due and waits for the thread", () => {
    expect(scheduleLine(schedule({ status: "missed", dueAt: NOW - 1 }), NOW)).toMatch(/^Missed /);
    expect(scheduleLine(schedule({ status: "ready", dueAt: NOW - 1 }), NOW)).toMatch(/^Due now/);
  });
});

describe("Schedules", () => {
  it("is a row each, one line of the message, until one is opened; one at a time", () => {
    mount([schedule({}), schedule({ id: "s2", prompt: "poll" })]);
    expect(screen.getAllByRole("button")).toHaveLength(2);
    expect(screen.queryByText(/say if it broke/)).toBeNull();
    unfold(/^check the deploy/);
    expect(screen.getByText(/say if it broke/)).toBeTruthy();
    unfold(/^poll/);
    expect(screen.queryByText(/say if it broke/)).toBeNull();
    unfold(/^poll/);
    expect(screen.getAllByRole("button")).toHaveLength(2);
  });

  it("edits, sends and deletes", async () => {
    const p = schedule({});
    const on = mount([p]);
    unfold(/^check the deploy/);
    await press("Edit");
    expect(on.onEdit).toHaveBeenCalledWith(p);
    await press("Send now");
    expect(on.onRun).toHaveBeenLastCalledWith("send_schedule", p);
    await press("Delete");
    expect(on.onRun).toHaveBeenLastCalledWith("cancel_schedule", p);
  });

  it("offers to retry one that failed, with its reason", () => {
    mount([schedule({ status: "failed", error: "provider is out of tokens" })]);
    unfold(/^check the deploy/);
    expect(screen.getByText("provider is out of tokens")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry now" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reschedule" })).toBeTruthy();
  });

  it("lets no second press through while one is on its way, and says when it fails", async () => {
    const error = vi.spyOn(toast, "error").mockImplementation(() => {});
    const on = mount([schedule({})]);
    let fail!: (e: Error) => void;
    on.onRun.mockImplementationOnce(() => new Promise<void>((_, reject) => (fail = reject)));
    unfold(/^check the deploy/);
    await press("Send now");
    expect(screen.getByRole("button", { name: "Delete" })).toHaveProperty("disabled", true);
    await act(async () => fail(new Error("offline")));
    expect(error).toHaveBeenCalledWith(expect.any(String), { description: "offline" });
    expect(screen.getByRole("button", { name: "Delete" })).toHaveProperty("disabled", false);
  });

  it("can be read but not acted on while the thread cannot take it", () => {
    mount([schedule({})], true);
    unfold(/^check the deploy/);
    for (const name of ["Edit", "Send now", "Delete"])
      expect(screen.getByRole("button", { name })).toHaveProperty("disabled", true);
  });

  it("opens the last run of one that starts its own threads", async () => {
    const on = mount([
      schedule({ title: "Backlog watch", target: "new", cron: "0 9 * * *", lastFiredAt: NOW - 1, lastOutcome: "started", lastThreadId: "run-7" }),
    ]);
    unfold(/^Backlog watch/);
    expect(screen.getByRole("button", { name: "Run now" })).toBeTruthy();
    await press("Open last run");
    expect(on.onOpenThread).toHaveBeenCalledWith("run-7");
  });
});

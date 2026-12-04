// @vitest-environment jsdom
import { fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ScheduledPrompts } from "./ScheduledPrompts";
import { render, wrap } from "~/test/harness";
import type { ScheduledPrompt } from "~/protocol";

const schedule = (over: Partial<ScheduledPrompt>): ScheduledPrompt => ({
  id: "s1",
  revision: 1,
  prompt: "",
  dueAt: Date.now() + 60_000,
  timeZone: "UTC",
  model: "",
  mode: "default",
  effort: "",
  serviceTier: "",
  status: "pending",
  ...over,
});

describe("scheduled prompts", () => {
  afterEach(() => vi.useRealTimers());

  // The usage-limit card shows and cancels the continuation it armed.
  it("leaves out a limit continuation", () => {
    render(
      <ScheduledPrompts
        schedules={[
          schedule({ id: "human", prompt: "check the deploy" }),
          schedule({ id: "limit", prompt: "carry on", kind: "limit" }),
        ]}
        onEdit={() => {}}
        onAction={async () => {}}
      />,
    );
    expect(screen.getByText("check the deploy")).toBeTruthy();
    expect(screen.queryByText("carry on")).toBeNull();
  });

  it("counts down from the time of the render, not the last minute tick", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-11T10:00:00Z"));
    const props = { onEdit: () => {}, onAction: async () => {} };
    const { rerender } = render(<ScheduledPrompts schedules={[]} {...props} />);
    // 59 seconds after the tick, a schedule made for five minutes from now arrives.
    vi.setSystemTime(new Date("2026-11-11T10:00:59Z"));
    rerender(wrap(<ScheduledPrompts schedules={[schedule({ dueAt: Date.now() + 5 * 60_000 })]} {...props} />));
    expect(screen.getByText(/in 5 min/)).toBeTruthy();
  });

  it("shows nothing when the continuation is all there is", () => {
    const { container } = render(
      <ScheduledPrompts
        schedules={[schedule({ kind: "limit" })]}
        onEdit={() => {}}
        onAction={async () => {}}
      />,
    );
    expect(container.querySelector("[aria-label='Scheduled messages']")).toBeNull();
  });

  it("shows an agent's repeating new-thread schedule and acts on it", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-04T10:00:00Z"));
    const p = schedule({
      id: "agent",
      title: "Backlog watch",
      prompt: "triage new issues",
      cron: "0 9 * * 1-5",
      timeZone: "Australia/Brisbane",
      dueAt: Date.now() + 3 * 3_600_000,
      target: "new",
      run: { harness: "codex", model: "gpt-5.5", effort: "high" },
      by: "agent",
      lastFiredAt: Date.now() - 86_400_000,
      lastOutcome: "started",
      lastThreadId: "run-7",
    });
    const onEdit = vi.fn();
    const onAction = vi.fn(async () => {});
    const onOpenThread = vi.fn();
    render(
      <ScheduledPrompts schedules={[p]} onEdit={onEdit} onAction={onAction} onOpenThread={onOpenThread} />,
    );
    expect(screen.getByText("Backlog watch")).toBeTruthy();
    expect(screen.getByText("by agent")).toBeTruthy();
    expect(screen.getByText("0 9 * * 1-5")).toBeTruthy();
    const detail = screen.getByText("0 9 * * 1-5").parentElement!.textContent!;
    expect(detail).toContain("Repeats");
    expect(detail).toContain("Australia/Brisbane");
    expect(detail).toContain("in 3 h");
    expect(detail).toContain("new thread");
    expect(detail).toContain("gpt-5.5 · high");
    expect(screen.getByText("run started")).toBeTruthy();
    // Both times read on Brisbane's clock, which the card already names: due
    // 11pm today there, last fired 8pm yesterday.
    const next = screen.getByText(/◷ Next/).textContent!;
    expect(next).toMatch(/· (11:00pm|23:00)/);
    expect(next).not.toMatch(/GMT/);
    expect(screen.getByText(/^Last/).textContent).toMatch(/^Last Thu (8:00pm|20:00)/);

    fireEvent.click(screen.getByRole("button", { name: "Open last run" }));
    expect(onOpenThread).toHaveBeenCalledWith("run-7");
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(onEdit).toHaveBeenCalledWith(p);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onAction).toHaveBeenCalledWith("cancel_schedule", p);
  });

  it("marks a missed firing of a repeating schedule without failing the schedule", () => {
    render(
      <ScheduledPrompts
        schedules={[
          schedule({
            cron: "*/30 * * * *",
            prompt: "poll",
            lastFiredAt: Date.now() - 3 * 3_600_000,
            lastOutcome: "missed",
          }),
        ]}
        onEdit={() => {}}
        onAction={async () => {}}
      />,
    );
    expect(screen.getByText(/◷ Next/)).toBeTruthy();
    expect(screen.getByText("missed")).toBeTruthy();
    // Sent into this thread, there is no run to open.
    expect(screen.queryByRole("button", { name: "Open last run" })).toBeNull();
    expect(screen.getByRole("button", { name: "Send now" })).toBeTruthy();
  });
});

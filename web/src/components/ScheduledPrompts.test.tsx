// @vitest-environment jsdom
import { fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ScheduledPrompts } from "./ScheduledPrompts";
import { zoneTag } from "~/lib/scheduleTime";
import { loadSchedulesOpen, saveSchedulesOpen } from "~/lib/schedulesOpen";
import { render, wrap } from "~/test/harness";
import type { ScheduledPrompt } from "~/protocol";

const reader = Intl.DateTimeFormat().resolvedOptions().timeZone;
// Zone tags like "GMT+10" go into patterns.
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// A wall-clock time on the reader's clock, 4 Dec 2026.
const at = (h: number, m: number) => new Date(2026, 11, 4, h, m).getTime();

const schedule = (over: Partial<ScheduledPrompt>): ScheduledPrompt => ({
  id: "s1",
  revision: 1,
  prompt: "",
  dueAt: Date.now() + 60_000,
  // The reader's own zone, so the line names none.
  timeZone: reader,
  model: "",
  mode: "default",
  effort: "",
  serviceTier: "",
  status: "pending",
  ...over,
});

const baseProps = {
  threadId: "t1",
  onEdit: () => {},
  onAction: async () => {},
};
// The one-line summary that expands into the cards.
const line = () => screen.getByRole("button", { expanded: false });
const openLine = () => screen.getByRole("button", { expanded: true });
const cards = () => document.querySelectorAll("[data-schedule-id]");

describe("scheduled prompts", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.useRealTimers());

  // The usage-limit card shows and cancels the continuation it armed.
  it("leaves out a limit continuation", () => {
    render(
      <ScheduledPrompts
        {...baseProps}
        schedules={[
          schedule({ id: "human", prompt: "check the deploy" }),
          schedule({ id: "limit", prompt: "carry on", kind: "limit" }),
        ]}
      />,
    );
    expect(line().textContent).toContain("check the deploy");
    fireEvent.click(line());
    expect(cards()).toHaveLength(1);
    expect(screen.queryByText("carry on")).toBeNull();
  });

  it("counts down from the time of the render, not the last minute tick", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-11T10:00:00Z"));
    saveSchedulesOpen("t1", true);
    const { rerender } = render(
      <ScheduledPrompts {...baseProps} schedules={[]} />,
    );
    // 59 seconds after the tick, a schedule made for five minutes from now arrives.
    vi.setSystemTime(new Date("2026-11-11T10:00:59Z"));
    rerender(
      wrap(
        <ScheduledPrompts
          {...baseProps}
          schedules={[schedule({ dueAt: Date.now() + 5 * 60_000 })]}
        />,
      ),
    );
    expect(screen.getByText(/in 5 min/)).toBeTruthy();
  });

  it("shows nothing when the continuation is all there is", () => {
    const { container } = render(
      <ScheduledPrompts
        {...baseProps}
        schedules={[schedule({ kind: "limit" })]}
      />,
    );
    expect(
      container.querySelector("[aria-label='Scheduled messages']"),
    ).toBeNull();
  });

  it("collapses a repeating schedule to one line and remembers when it is opened", () => {
    vi.useFakeTimers();
    vi.setSystemTime(at(3, 0));
    const p = schedule({
      title: "Backlog watch",
      prompt: "triage new issues",
      cron: "*/30 * * * *",
      dueAt: at(3, 30),
    });
    const { unmount } = render(
      <ScheduledPrompts {...baseProps} schedules={[p]} />,
    );
    expect(line().textContent).toMatch(
      /^◷Backlog watch· next (3:30am|03:30)· every 30 min$/,
    );
    expect(cards()).toHaveLength(0);

    fireEvent.click(line());
    expect(cards()).toHaveLength(1);
    unmount();
    // Opened, it opens again next time.
    const again = render(<ScheduledPrompts {...baseProps} schedules={[p]} />);
    expect(cards()).toHaveLength(1);
    fireEvent.click(openLine());
    expect(cards()).toHaveLength(0);
    again.unmount();
    render(<ScheduledPrompts {...baseProps} schedules={[p]} />);
    expect(cards()).toHaveLength(0);
  });

  it("keeps each thread's expanded state apart", () => {
    const p = schedule({ prompt: "poll" });
    const first = render(<ScheduledPrompts {...baseProps} schedules={[p]} />);
    fireEvent.click(line());
    first.unmount();
    render(<ScheduledPrompts {...baseProps} threadId="t2" schedules={[p]} />);
    expect(cards()).toHaveLength(0);
  });

  it("names a one-off by its first prompt line and shows only its time", () => {
    vi.useFakeTimers();
    vi.setSystemTime(at(3, 0));
    render(
      <ScheduledPrompts
        {...baseProps}
        schedules={[
          schedule({
            prompt: "Continue the feature\nthen open the PR",
            dueAt: at(13, 30),
          }),
        ]}
      />,
    );
    expect(line().textContent).toMatch(
      /^◷Continue the feature· (1:30pm|13:30)$/,
    );
  });

  it("sums several schedules up by the soonest", () => {
    vi.useFakeTimers();
    vi.setSystemTime(at(3, 0));
    render(
      <ScheduledPrompts
        {...baseProps}
        schedules={[
          schedule({ id: "a", dueAt: at(5, 0) }),
          schedule({ id: "b", dueAt: at(4, 15) }),
          schedule({ id: "c", dueAt: at(9, 0) }),
        ]}
      />,
    );
    expect(line().textContent).toMatch(/^◷3 schedules· next (4:15am|04:15)$/);
  });

  it("opens a failed schedule by itself, and again for a new failure after it was collapsed", () => {
    const failed = schedule({ prompt: "deploy", status: "failed" });
    const { rerender } = render(
      <ScheduledPrompts {...baseProps} schedules={[failed]} />,
    );
    expect(openLine().className).toContain("text-destructive");
    expect(openLine().textContent).toContain("failed");
    expect(cards()).toHaveLength(1);

    fireEvent.click(openLine());
    expect(cards()).toHaveLength(0);
    // Collapsing a problem is not remembered as the thread's choice to open.
    expect(loadSchedulesOpen("t1")).toBe(false);

    rerender(
      wrap(
        <ScheduledPrompts
          {...baseProps}
          schedules={[
            failed,
            schedule({ id: "s2", prompt: "poll", status: "missed" }),
          ]}
        />,
      ),
    );
    expect(cards()).toHaveLength(2);
    // Nothing left to fire: no "next", only what needs attention.
    expect(openLine().textContent).toBe("◷2 schedules· 2 need attention");
  });

  it("stays collapsed when one of two failures clears", () => {
    const failing = (id: string, lastFiredAt: number) =>
      schedule({
        id,
        cron: "*/30 * * * *",
        lastFiredAt,
        lastOutcome: "failed",
      });
    const { rerender } = render(
      <ScheduledPrompts
        {...baseProps}
        schedules={[failing("a", 1), failing("b", 1)]}
      />,
    );
    fireEvent.click(openLine());
    rerender(
      wrap(
        <ScheduledPrompts
          {...baseProps}
          schedules={[
            schedule({ id: "a", cron: "*/30 * * * *", lastOutcome: "sent" }),
            failing("b", 1),
          ]}
        />,
      ),
    );
    expect(cards()).toHaveLength(0);
    // b failing again is news.
    rerender(
      wrap(
        <ScheduledPrompts
          {...baseProps}
          schedules={[
            schedule({ id: "a", cron: "*/30 * * * *", lastOutcome: "sent" }),
            failing("b", 2),
          ]}
        />,
      ),
    );
    expect(cards()).toHaveLength(2);
  });

  it("stays collapsed when a repeating schedule with an old miss comes due", () => {
    const watch = (status: ScheduledPrompt["status"]) =>
      schedule({
        cron: "*/30 * * * *",
        status,
        lastFiredAt: 1,
        lastOutcome: "missed",
      });
    const { rerender } = render(
      <ScheduledPrompts {...baseProps} schedules={[watch("pending")]} />,
    );
    fireEvent.click(openLine());
    rerender(
      wrap(<ScheduledPrompts {...baseProps} schedules={[watch("ready")]} />),
    );
    expect(cards()).toHaveLength(0);
  });

  it("says a due schedule is due when summing several up", () => {
    vi.useFakeTimers();
    vi.setSystemTime(at(3, 0));
    render(
      <ScheduledPrompts
        {...baseProps}
        schedules={[
          schedule({ id: "a", dueAt: at(2, 45), status: "ready" }),
          schedule({ id: "b", dueAt: at(4, 15) }),
        ]}
      />,
    );
    expect(line().textContent).toMatch(/^◷2 schedules· due (2:45am|02:45)$/);
  });

  it("does not hold a rescheduled one-off's old miss against it", () => {
    render(
      <ScheduledPrompts
        {...baseProps}
        schedules={[schedule({ prompt: "deploy", lastOutcome: "missed" })]}
      />,
    );
    expect(line().className).not.toContain("text-destructive");
    expect(cards()).toHaveLength(0);
  });

  it("keeps a repeating schedule's rule while it waits for the thread", () => {
    vi.useFakeTimers();
    vi.setSystemTime(at(3, 31));
    render(
      <ScheduledPrompts
        {...baseProps}
        schedules={[
          schedule({
            prompt: "poll",
            cron: "*/30 * * * *",
            status: "ready",
            dueAt: at(3, 30),
          }),
        ]}
      />,
    );
    expect(line().textContent).toMatch(/· due (3:30am|03:30)· every 30 min$/);
  });

  it("names the schedule's zone when the reader's clock differs", () => {
    const zone = reader === "UTC" ? "Australia/Brisbane" : "UTC";
    const p = schedule({ prompt: "poll", timeZone: zone });
    render(<ScheduledPrompts {...baseProps} schedules={[p]} />);
    expect(line().textContent).toMatch(
      new RegExp(` ${escape(zoneTag(p.dueAt, zone))}$`),
    );
  });

  it("stays open once the problem it opened for is dealt with", () => {
    const ok = schedule({ id: "ok", prompt: "poll" });
    const { rerender } = render(
      <ScheduledPrompts
        {...baseProps}
        schedules={[schedule({ prompt: "deploy", status: "failed" }), ok]}
      />,
    );
    expect(cards()).toHaveLength(2);
    // The failed one is cancelled; the other card stays where it was.
    rerender(wrap(<ScheduledPrompts {...baseProps} schedules={[ok]} />));
    expect(openLine().className).not.toContain("text-destructive");
    expect(cards()).toHaveLength(1);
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
      <ScheduledPrompts
        threadId="t1"
        schedules={[p]}
        onEdit={onEdit}
        onAction={onAction}
        onOpenThread={onOpenThread}
      />,
    );
    // On Brisbane's clock, named unless the reader is on it too.
    const tag = zoneTag(p.dueAt, "Australia/Brisbane");
    expect(line().textContent).toMatch(
      new RegExp(
        `· next (11:00pm|23:00)${tag && ` ${escape(tag)}`}· weekdays$`,
      ),
    );
    fireEvent.click(line());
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
    expect(screen.getByText(/^Last/).textContent).toMatch(
      /^Last Thu (8:00pm|20:00)/,
    );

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
        {...baseProps}
        schedules={[
          schedule({
            cron: "*/30 * * * *",
            prompt: "poll",
            lastFiredAt: Date.now() - 3 * 3_600_000,
            lastOutcome: "missed",
          }),
        ]}
      />,
    );
    // Red and open: the line says so, and the card is already showing.
    expect(openLine().className).toContain("text-destructive");
    expect(openLine().textContent).toContain("every 30 min · last missed");
    expect(screen.getByText(/◷ Next/)).toBeTruthy();
    expect(screen.getByText("missed")).toBeTruthy();
    // Sent into this thread, there is no run to open.
    expect(screen.queryByRole("button", { name: "Open last run" })).toBeNull();
    expect(screen.getByRole("button", { name: "Send now" })).toBeTruthy();
  });
});

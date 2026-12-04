// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ScheduleDialog, type ScheduleInput } from "./ScheduleDialog";
import { render } from "~/test/harness";
import type { ScheduledPrompt } from "~/protocol";

const schedule = (over: Partial<ScheduledPrompt>): ScheduledPrompt => ({
  id: "s1",
  revision: 3,
  prompt: "triage new issues",
  dueAt: Date.now() + 3_600_000,
  timeZone: "Australia/Brisbane",
  model: "",
  mode: "default",
  effort: "",
  serviceTier: "",
  status: "pending",
  ...over,
});

function open(p?: ScheduledPrompt) {
  const onSave = vi.fn(async (_: ScheduleInput) => {});
  const onClose = vi.fn();
  render(
    <ScheduleDialog
      initialText={p?.prompt ?? "deploy"}
      schedule={p}
      onClose={onClose}
      onSave={onSave}
    />,
  );
  return { onSave, onClose };
}

describe("schedule dialog", () => {
  it("edits a repeating schedule's cron and title, never its time", async () => {
    const { onSave, onClose } = open(
      schedule({ cron: "0 9 * * 1-5", title: "Backlog watch", by: "agent" }),
    );
    expect(screen.queryByRole("button", { name: "In…" })).toBeNull();
    expect(screen.queryByLabelText("Date and time")).toBeNull();
    const cron = screen.getByLabelText(/Repeats on/);
    fireEvent.change(cron, { target: { value: "0 9 * *" } });
    expect(screen.getByRole("alert").textContent).toMatch(/5 fields/);
    expect(
      (screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled,
    ).toBe(true);

    fireEvent.change(cron, { target: { value: " 30  8 * * 1-5 " } });
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Morning backlog" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "triage new issues",
        cron: "30 8 * * 1-5",
        title: "Morning backlog",
        timeZone: "Australia/Brisbane",
      }),
    );
  });

  it("keeps a one-off a one-off, and lets it go days ahead", async () => {
    const { onSave, onClose } = open();
    expect(screen.queryByLabelText(/Repeats on/)).toBeNull();
    fireEvent.change(screen.getByLabelText("Hours"), { target: { value: "48" } });
    const before = Date.now();
    fireEvent.click(screen.getByRole("button", { name: "Schedule message" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    const input = onSave.mock.calls[0][0];
    expect(input.cron).toBeUndefined();
    expect(input.title).toBe("");
    expect(input.dueAt - before).toBeGreaterThanOrEqual(48 * 3_600_000);
  });

  it("refuses a one-off more than 30 days out", () => {
    open();
    fireEvent.change(screen.getByLabelText("Hours"), { target: { value: String(31 * 24) } });
    expect(screen.getByRole("alert").textContent).toMatch(/30 days/);
  });
});

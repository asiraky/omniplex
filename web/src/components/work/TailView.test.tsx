// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Job, JobOutputResult } from "~/protocol";
import { render } from "~/test/harness";

import type { NodeAction } from "./actions";
import { TailView } from "./TailView";

const shell = (over: Partial<Job> = {}): Job => ({
  id: "sh1",
  toolCallId: "call1",
  depth: 0,
  kind: "shell",
  name: "pnpm test",
  status: "running",
  usage: {},
  outputFile: "/tmp/sh1.out",
  startedAt: Date.now() - 10_000,
  ...over,
});

const reply = (over: Partial<JobOutputResult>): JobOutputResult => ({ text: "", offset: 0, done: false, ...over });

const STOP: NodeAction = { key: "stop", label: "Stop", destructive: true };

function mount(
  job: Job,
  replies: JobOutputResult[],
  opts: { workAckSeq?: number; canJump?: boolean; actions?: NodeAction[] } = {},
) {
  const queue = [...replies];
  const command = vi.fn((_name: string, _args: unknown) => {
    const next = queue.shift();
    return next ? Promise.resolve(next) : new Promise(() => {});
  });
  const onAction = vi.fn();
  const onCopy = vi.fn();
  render(
    <TailView
      threadId="s1"
      job={job}
      command={command}
      workAckSeq={opts.workAckSeq ?? 0}
      phone={false}
      actions={opts.actions ?? [STOP]}
      onAction={onAction}
      onBack={() => {}}
      onCopy={onCopy}
      canJump={opts.canJump ?? true}
    />,
  );
  return { command, onAction, onCopy };
}

const bar = () =>
  within(screen.getByRole("toolbar", { name: "Output" }))
    .getAllByRole("button")
    .map((b) => b.textContent?.trim());

afterEach(() => vi.useRealTimers());

describe("TailView", () => {
  it("offers a running shell stop, copy, jump to end and following", async () => {
    const { command, onAction, onCopy } = mount(shell(), [reply({ text: "ok 1\n", offset: 5 })]);
    expect(bar()).toEqual(["Stop", "Copy", "Jump to end", "Following"]);

    await screen.findByText("ok 1");
    expect(command).toHaveBeenCalledWith("thread_job_output", { threadId: "s1", jobId: "sh1", offset: 0 });
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    expect(onCopy).toHaveBeenCalledWith("ok 1\n");
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(onAction).toHaveBeenCalledWith("stop");

    const follow = screen.getByRole("button", { name: "Following" });
    expect(follow.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(follow);
    expect(follow.getAttribute("aria-pressed")).toBe("false");
  });

  it("cannot copy before any output has arrived", () => {
    mount(shell(), []);
    expect((screen.getByRole("button", { name: "Copy" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("offers a finished shell copy and jump to call, and no stop", async () => {
    const { onAction } = mount(shell({ status: "completed", exitCode: 0, finishedAt: Date.now() }), [
      reply({ text: "done\n", offset: 5, done: true, status: "completed", exitCode: 0 }),
    ]);
    expect(bar()).toEqual(["Copy", "Jump to call"]);
    fireEvent.click(screen.getByRole("button", { name: "Jump to call" }));
    expect(onAction).toHaveBeenCalledWith("jump");
  });

  it("leaves jump to call out when the call is not on screen", () => {
    mount(shell({ status: "completed", exitCode: 0 }), [], { canJump: false });
    expect(bar()).toEqual(["Copy"]);
  });

  it("adds Dismiss to a failure not yet dismissed, and only then", async () => {
    const failed = shell({ status: "failed", exitCode: 1, finishedSeq: 7 });
    const { onAction } = mount(failed, [], { workAckSeq: 3 });
    expect(bar()).toEqual(["Dismiss", "Copy", "Jump to call"]);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(onAction).toHaveBeenCalledWith("dismiss");
  });

  it("drops Dismiss once the failure is acknowledged", () => {
    mount(shell({ status: "failed", exitCode: 1, finishedSeq: 7 }), [], { workAckSeq: 7 });
    expect(bar()).toEqual(["Copy", "Jump to call"]);
  });

  it("reads a job the server has since finished as finished, though the snapshot says it runs", async () => {
    mount(shell(), [reply({ text: "boom\n", offset: 5, done: true, status: "failed", exitCode: 2, finishedAt: Date.now() })]);
    expect(bar()).toContain("Stop");
    await screen.findByText("boom");
    expect(screen.getByText("exit 2")).toBeTruthy();
    expect(bar()).not.toContain("Stop");
  });

  it("resumes each read where the last left off and stops polling once done", async () => {
    vi.useFakeTimers();
    const { command } = mount(shell(), [
      reply({ text: "a", offset: 1 }),
      reply({ text: "b", offset: 2, done: true, status: "completed", exitCode: 0 }),
    ]);
    await act(async () => {});
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(command.mock.calls.map((c) => (c[1] as { offset: number }).offset)).toEqual([0, 1]);
    expect(screen.getByTestId("tail-output").textContent).toBe("ab");
  });

  it("replaces what it shows when the job has no output file", async () => {
    vi.useFakeTimers();
    mount(shell({ outputFile: undefined }), [
      reply({ text: "line 1\n", replace: true }),
      reply({ text: "line 1\nline 2\n", replace: true }),
    ]);
    await act(async () => {});
    expect(screen.getByTestId("tail-output").textContent).toBe("line 1\n");
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(screen.getByTestId("tail-output").textContent).toBe("line 1\nline 2\n");
  });

  it("offers no stop when the menu has none: the harness cannot stop a job", () => {
    mount(shell(), [], { actions: [] });
    expect(bar()).toEqual(["Copy", "Jump to end", "Following"]);
  });

  it("keeps what it shows through a failed read, says it is reconnecting, and retries with backoff", async () => {
    vi.useFakeTimers();
    const replies: (JobOutputResult | Error)[] = [
      reply({ text: "a", offset: 1 }),
      new Error("socket closed"),
      new Error("socket closed"),
      reply({ text: "b", offset: 2 }),
    ];
    const command = vi.fn((_name: string, _args: unknown) => {
      const next = replies.shift();
      if (next instanceof Error) return Promise.reject(next);
      return next ? Promise.resolve(next) : new Promise(() => {});
    });
    const view = render(
      <TailView
        threadId="s1"
        job={shell()}
        command={command}
        workAckSeq={0}
        phone={false}
        actions={[STOP]}
        onAction={() => {}}
        onBack={() => {}}
        onCopy={() => {}}
        canJump={false}
      />,
    );
    await act(async () => {});
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(screen.getByTestId("tail-output").textContent).toBe("a");
    expect(screen.getByRole("status").textContent).toContain("reconnecting");

    // The first retry waits 2s, the second longer; each asks from the same offset.
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(command).toHaveBeenCalledTimes(3);
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(command).toHaveBeenCalledTimes(3);
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(command).toHaveBeenCalledTimes(4);
    expect(command.mock.calls.map((c) => (c[1] as { offset: number }).offset)).toEqual([0, 1, 1, 1]);
    expect(screen.getByTestId("tail-output").textContent).toBe("ab");
    expect(screen.queryByRole("status")).toBeNull();

    // Closed, it asks nothing more.
    view.unmount();
    replies.push(new Error("gone"));
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(command).toHaveBeenCalledTimes(4);
  });
});

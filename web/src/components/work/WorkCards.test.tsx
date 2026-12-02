// @vitest-environment jsdom
import { act, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { Job, JobOutputResult } from "~/protocol";
import { render, wrap } from "~/test/harness";

import { FailedCard } from "./WorkCards";

const failed = (over: Partial<Job> = {}): Job => ({
  id: "sh1",
  depth: 0,
  kind: "shell",
  name: "go test ./...",
  status: "failed",
  usage: {},
  exitCode: 1,
  outputFile: "/tmp/sh1.out",
  activity: "Ran the tests, which failed.",
  ...over,
});

function mount(job: Job, command?: (name: string, args: unknown) => Promise<any>) {
  return render(
    <FailedCard
      job={job}
      phone={false}
      crumb={[]}
      threadId="s1"
      command={command}
      onDismiss={() => {}}
      onOpen={() => {}}
    />,
  );
}

const shown = () => document.querySelector("pre")?.textContent;

describe("FailedCard", () => {
  it("reads the end of a failed shell's output once, and shows its last lines", async () => {
    let answer!: (r: JobOutputResult) => void;
    const command = vi.fn(() => new Promise<JobOutputResult>((r) => (answer = r)));
    const view = mount(failed(), command);
    // What the snapshot says, until the read lands.
    expect(shown()).toBe("Ran the tests, which failed.");

    // 5000 bytes in the file, the last 2048 read: the first line is cut.
    await act(async () => answer({ text: "lf line\nok a\nFAIL b\nexit status 1\n", offset: 5000, done: true }));
    expect(shown()).toBe("ok a\nFAIL b\nexit status 1");
    expect(command).toHaveBeenCalledExactlyOnceWith("thread_job_output", { threadId: "s1", jobId: "sh1", offset: -2048 });

    // A new command function, as each render of the Work view hands down, asks nothing more.
    view.rerender(
      wrap(<FailedCard job={failed()} phone={false} crumb={[]} threadId="s1" command={vi.fn()} onDismiss={() => {}} onOpen={() => {}} />),
    );
    expect(command).toHaveBeenCalledOnce();
  });

  it("keeps the first line of a file read whole", async () => {
    const text = "only line\n";
    mount(failed(), () => Promise.resolve({ text, offset: text.length, done: true }));
    await act(async () => {});
    expect(shown()).toBe("only line");
  });

  it("shows a job's call text whole when it has no output file", async () => {
    mount(failed({ outputFile: undefined }), () =>
      Promise.resolve({ text: "$ make\nerror: boom\n", offset: 0, done: true, replace: true }),
    );
    await act(async () => {});
    expect(shown()).toBe("$ make\nerror: boom");
  });

  it("falls back to what the snapshot says when the read fails", async () => {
    mount(failed({ error: "exit status 2" }), () => Promise.reject(new Error("offline")));
    await act(async () => {});
    expect(shown()).toBe("exit status 2");
  });

  it("does not read an agent's output: its error is what it said", async () => {
    const command = vi.fn();
    mount(failed({ kind: "agent", name: "Explore", outputFile: undefined, error: "context overflow" }), command);
    await act(async () => {});
    expect(command).not.toHaveBeenCalled();
    expect(screen.getByText("context overflow")).toBeTruthy();
  });
});

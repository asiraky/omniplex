// @vitest-environment jsdom
import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { Job } from "~/protocol";
import { render } from "~/test/harness";

import { FailedCard } from "./WorkCards";

const failed = (over: Partial<Job> = {}): Job => ({
  id: "a1",
  depth: 0,
  kind: "agent",
  name: "Explore",
  status: "failed",
  usage: {},
  activity: "Read the repo.",
  ...over,
});

function mount(job: Job, phone = false) {
  const onDismiss = vi.fn();
  const onOpen = vi.fn();
  render(<FailedCard job={job} phone={phone} crumb={[]} onDismiss={onDismiss} onOpen={onOpen} />);
  return { onDismiss, onOpen };
}

const shown = () => document.querySelector("pre")?.textContent;

describe("FailedCard", () => {
  it("shows the end of a failed agent's error, else what it last did", () => {
    mount(failed({ error: "one\ntwo\nthree\ncontext overflow\n" }));
    expect(shown()).toBe("two\nthree\ncontext overflow");
  });

  it("falls back to its activity when it said no error", () => {
    mount(failed());
    expect(shown()).toBe("Read the repo.");
  });

  it("leaves the output off a phone, and still dismisses and opens", () => {
    const { onDismiss, onOpen } = mount(failed({ error: "boom" }), true);
    expect(shown()).toBeUndefined();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(onDismiss).toHaveBeenCalledOnce();
    expect(onOpen).toHaveBeenCalledOnce();
  });
});

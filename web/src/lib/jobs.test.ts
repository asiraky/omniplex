import { describe, expect, it } from "vitest";

import type { Job } from "../protocol";
import { classifyJob, liveJobCount } from "./jobs";

function job(over: Partial<Job> & { id: string }): Job {
  return { depth: 0, kind: "agent", status: "running", usage: {}, ...over };
}

describe("classifyJob", () => {
  it("names shells, monitors and housekeeping; everything else is an agent", () => {
    expect(classifyJob("local_bash")).toBe("shell");
    expect(classifyJob("shell")).toBe("shell");
    expect(classifyJob("monitor")).toBe("monitor");
    expect(classifyJob("monitor_mcp")).toBe("monitor");
    expect(classifyJob("plan")).toBe("inert");
    expect(classifyJob("dream")).toBe("inert");
    expect(classifyJob("Explore")).toBe("agent");
    expect(classifyJob(undefined)).toBe("agent");
  });
});

describe("liveJobCount", () => {
  it("counts running and paused jobs, ignoring inert", () => {
    const jobs = [
      job({ id: "a" }),
      job({ id: "b", status: "paused" }),
      job({ id: "c", status: "completed" }),
      job({ id: "s", kind: "shell" }),
      job({ id: "m", kind: "monitor", status: "failed" }),
      job({ id: "i", kind: "inert" }),
    ];
    expect(liveJobCount(jobs)).toBe(3);
  });
});

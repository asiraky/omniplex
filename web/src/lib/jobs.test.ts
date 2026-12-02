import { describe, expect, it } from "vitest";

import type { Item, Job } from "../protocol";
import { agentStatus, classifyJob, liveJobCount } from "./jobs";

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

describe("agentStatus", () => {
  const spawn = (status?: Item["status"]): Item => ({ id: "t", kind: "tool", toolKind: "agent", status });

  it("renames the job's status for a reader", () => {
    expect(agentStatus(job({ id: "a" }), spawn())).toBe("running");
    expect(agentStatus(job({ id: "a", status: "paused" }), spawn())).toBe("waiting");
    expect(agentStatus(job({ id: "a", status: "completed" }), spawn())).toBe("completed");
    expect(agentStatus(job({ id: "a", status: "failed" }), spawn())).toBe("failed");
    expect(agentStatus(job({ id: "a", status: "stopped" }), spawn())).toBe("stopped");
    expect(agentStatus(job({ id: "a", status: "interrupted" }), spawn())).toBe("stopped");
  });

  it("prefers the job over the spawn call it came from", () => {
    expect(agentStatus(job({ id: "a", status: "running" }), spawn("completed"))).toBe("running");
  });

  it("falls back to the spawn call before the harness reports a job", () => {
    expect(agentStatus(undefined, spawn("pending"))).toBe("queued");
    expect(agentStatus(undefined, spawn())).toBe("queued");
    expect(agentStatus(undefined, spawn("in_progress"))).toBe("running");
    expect(agentStatus(undefined, spawn("completed"))).toBe("completed");
    expect(agentStatus(undefined, spawn("failed"))).toBe("failed");
    expect(agentStatus(undefined, spawn("cancelled"))).toBe("stopped");
    expect(agentStatus(undefined, spawn("declined"))).toBe("stopped");
  });
});

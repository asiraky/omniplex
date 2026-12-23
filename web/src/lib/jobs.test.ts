import { describe, expect, it } from "vitest";

import { classifyJob } from "./jobs";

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

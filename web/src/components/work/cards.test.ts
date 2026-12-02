import { describe, expect, it } from "vitest";

import { tailLines } from "./cards";

describe("tailLines", () => {
  it("keeps the last real lines past a trailing blank and exit marker", () => {
    const out = "ls: /nonexistent: No such file\ntail-line-1\ntail-line-2\n\n[exited with code 3]\n";
    expect(tailLines(out, 2)).toBe("tail-line-1\ntail-line-2");
  });

  it("drops Pi's exit line too", () => {
    expect(tailLines("boom\nCommand exited with code 1", 3)).toBe("boom");
  });

  it("keeps a line that only mentions an exit code", () => {
    expect(tailLines("child exited with code 2 after retry", 3)).toBe("child exited with code 2 after retry");
  });

  it("says nothing when there is nothing", () => {
    expect(tailLines(undefined, 3)).toBe("");
    expect(tailLines("\n\n[exited with code 0]\n", 3)).toBe("");
  });
});

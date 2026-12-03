import { describe, expect, it } from "vitest";

import { tailLines } from "./cards";

describe("tailLines", () => {
  it("keeps the last real lines past trailing blanks", () => {
    expect(tailLines("first\nsecond\nthird\n\n", 2)).toBe("second\nthird");
  });

  it("says nothing when there is nothing", () => {
    expect(tailLines(undefined, 3)).toBe("");
    expect(tailLines("\n\n", 3)).toBe("");
  });
});

// @vitest-environment jsdom
import { cleanup, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { render } from "~/test/harness";

import { RollupChips } from "./RollupChips";

const chips = () => Array.from(screen.getByRole("img").children).map((c) => c.textContent);

describe("RollupChips", () => {
  it("puts the worst first and leaves out what is zero", () => {
    render(<RollupChips rollup={{ running: 3, watching: 1, needsYou: 2 }} />);
    expect(chips()).toEqual(["2", "3", "1"]);
    expect(screen.getByRole("img").getAttribute("aria-label")).toBe("2 needs you, 3 running, 1 watching");
    cleanup();
    render(<RollupChips rollup={{ running: 0, watching: 1, needsYou: 0 }} />);
    expect(chips()).toEqual(["1"]);
  });

  it("renders nothing when nothing is going on", () => {
    const { container } = render(<RollupChips rollup={{ running: 0, watching: 0, needsYou: 0 }} />);
    expect(container.textContent).toBe("");
    expect(screen.queryByRole("img")).toBeNull();
  });
});

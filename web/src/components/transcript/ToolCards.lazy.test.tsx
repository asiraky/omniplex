// @vitest-environment jsdom
import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { render } from "~/test/harness";

import { ToolCard } from "./ToolCards";

// The diff renderer is its own chunk, which a dropped connection or a redeploy
// can leave unloadable.
vi.mock("./ToolDiff", () => {
  throw new Error("Failed to fetch dynamically imported module");
});

describe("a tool card whose diff renderer cannot load", () => {
  it("shows the patch as text instead of taking the transcript down", async () => {
    render(
      <ToolCard
        threadId="t1"
        item={{
          id: "e1",
          kind: "tool",
          title: "Edit a.ts",
          status: "completed",
          content: [{ type: "diff", path: "a.ts", text: "@@ -1 +1 @@\n-old\n+new\n" }],
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Edit a\.ts/ }));
    expect(await screen.findByText(/-old\s+\+new/, undefined, { timeout: 3000 })).toBeTruthy();
  });
});

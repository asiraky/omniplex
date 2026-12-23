// @vitest-environment jsdom
import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { render, wrap } from "~/test/harness";
import type { TurnDiff } from "~/protocol";
import { ChangedFiles } from "./ChangedFiles";

// Four files over four areas: more than the preview shows, so a collapsed
// card has a "Show all" chip as well as the three it picks.
const diff: TurnDiff = {
  turnId: "t2",
  files: [
    { path: "web/src/app.ts", status: "modified", additions: 3, deletions: 1 },
    { path: "internal/server/run.go", status: "added", additions: 40, deletions: 0 },
    { path: "docs/notes.md", status: "modified", additions: 2, deletions: 2 },
    { path: "README.md", status: "modified", additions: 1, deletions: 0 },
  ],
  additions: 46,
  deletions: 3,
};

const summary = () => screen.getByRole("button", { name: /4 files changed/ });
// A file row and a preview chip both carry the file's full path as a title,
// so this finds whichever of the two the card is drawing.
const fileButton = (path: string) => screen.queryByTitle(path);

describe("ChangedFiles", () => {
  it("starts collapsed, the newest turn's card on its preview chips and an older one on its summary alone", () => {
    const { unmount } = render(<ChangedFiles diff={diff} turnNumber={2} latest onOpenDiff={() => {}} />);
    expect(summary().getAttribute("aria-expanded")).toBe("false");
    expect(fileButton("web/src/app.ts")).toBeTruthy();
    // README.md is the fourth area's file, one past the three chips.
    expect(fileButton("README.md")).toBeNull();
    unmount();

    render(<ChangedFiles diff={diff} turnNumber={2} latest={false} onOpenDiff={() => {}} />);
    expect(summary().getAttribute("aria-expanded")).toBe("false");
    expect(fileButton("web/src/app.ts")).toBeNull();
  });

  it("opens the diff on this turn, at the file clicked or the first file", () => {
    const onOpenDiff = vi.fn();
    render(<ChangedFiles diff={diff} turnNumber={2} latest onOpenDiff={onOpenDiff} />);

    fireEvent.click(fileButton("docs/notes.md")!);
    expect(onOpenDiff).toHaveBeenLastCalledWith("docs/notes.md", expect.objectContaining({ id: "t2", number: 2 }));

    fireEvent.click(summary());
    fireEvent.click(fileButton("internal/server/run.go")!);
    expect(onOpenDiff).toHaveBeenLastCalledWith("internal/server/run.go", expect.objectContaining({ id: "t2", number: 2 }));

    fireEvent.click(screen.getByRole("button", { name: "Open diff" }));
    expect(onOpenDiff).toHaveBeenLastCalledWith("web/src/app.ts", expect.objectContaining({ id: "t2", number: 2 }));
  });

  it("opens from the chips' own \"Show all\"", () => {
    render(<ChangedFiles diff={diff} turnNumber={2} latest onOpenDiff={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Show all 4 files" }));
    expect(summary().getAttribute("aria-expanded")).toBe("true");
    expect(fileButton("README.md")).toBeTruthy();
  });

  it("stays open once the reader opened it, when a newer turn lands", () => {
    const { rerender } = render(<ChangedFiles diff={diff} turnNumber={2} latest onOpenDiff={() => {}} />);
    fireEvent.click(summary());
    rerender(wrap(<ChangedFiles diff={diff} turnNumber={2} latest={false} onOpenDiff={() => {}} />));
    expect(summary().getAttribute("aria-expanded")).toBe("true");
  });

  describe("files too big to snapshot", () => {
    const video = { path: "recordings/demo/raw.webm", size: 152_000_000 };
    const note = () => screen.queryByText(/Too large to diff/);

    it("draws a card of only skipped files as the note, with nothing to open", () => {
      const onOpenDiff = vi.fn();
      render(
        <ChangedFiles
          diff={{ turnId: "t3", files: [], additions: 0, deletions: 0, skipped: [video] }}
          turnNumber={3}
          latest
          onOpenDiff={onOpenDiff}
        />,
      );
      expect(note()).toBeTruthy();
      const name = screen.getByTitle(video.path);
      expect(name.textContent).toBe("raw.webm");
      expect(screen.getByText(/152 MB/)).toBeTruthy();
      expect(screen.queryByRole("button")).toBeNull();
      fireEvent.click(name);
      expect(onOpenDiff).not.toHaveBeenCalled();
    });

    it("notes skipped files under the changed ones, open or closed, without counting them", () => {
      render(<ChangedFiles diff={{ ...diff, skipped: [video] }} turnNumber={2} latest={false} onOpenDiff={() => {}} />);
      expect(summary().getAttribute("aria-expanded")).toBe("false");
      expect(note()).toBeTruthy();
      expect(screen.getByTitle(video.path)).toBeTruthy();

      fireEvent.click(summary());
      expect(summary().getAttribute("aria-expanded")).toBe("true");
      expect(note()).toBeTruthy();
      expect(fileButton("README.md")).toBeTruthy();
    });

    it("has no note when nothing was skipped", () => {
      render(<ChangedFiles diff={diff} turnNumber={2} latest onOpenDiff={() => {}} />);
      expect(note()).toBeNull();
    });
  });
});

// @vitest-environment jsdom
import { act, fireEvent, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createThreadStore } from "~/app/threadStore";
import { usePanel } from "~/app/usePanel";
import type { ThreadMeta } from "~/protocol";
import { render, viewport } from "~/test/harness";
import { threadTree } from "~/threadTree";

/** The Work view's import, held until the test settles it. */
const gate = vi.hoisted(() => {
  let settle: { resolve: () => void; reject: (e: Error) => void } | undefined;
  let held = Promise.resolve();
  return {
    hold() {
      held = new Promise<void>((resolve, reject) => {
        settle = { resolve, reject };
      });
    },
    wait: () => held,
    reject: (e: Error) => settle!.reject(e),
  };
});

vi.mock("./WorkSurface", async (importOriginal) => {
  await gate.wait();
  return importOriginal();
});

const tree = threadTree([{ id: "s1", title: "s1", phase: "idle", harness: "claude" } as ThreadMeta]);

// Each test starts from a fresh module registry, so the chunk inside starts
// empty: what one test let in does not carry into the next.
let ThreadWork: typeof import("./ThreadWork").ThreadWork;
beforeEach(async () => {
  vi.resetModules();
  ({ ThreadWork } = await import("./ThreadWork"));
});

function Thread() {
  const panel = usePanel(createThreadStore(null));
  return (
    <>
      <button type="button" onClick={() => panel.openJobs("job-1")}>
        Open job
      </button>
      <output aria-label="focus">{panel.workFocus?.jobId ?? ""}</output>
      <ThreadWork
        threadId="s1"
        tree={tree}
        lastViewedSeq={0}
        panel={panel}
        clientRef={{ current: null }}
        schedulesDisabled={false}
        onEditSchedule={() => {}}
        onScheduleAction={async () => {}}
        resolvePermissionIn={() => {}}
        focusQuestion={() => {}}
        childPrompts={{ prompts: [], resolvePermission: () => {}, resolveElicitation: () => {} }}
        onOpenThread={() => {}}
        showInChat={() => {}}
      />
    </>
  );
}

const close = () => screen.queryByRole("button", { name: "Close work" });

describe("ThreadWork's phone sheet before the Work view has arrived", () => {
  it("can be closed while it loads and after the fetch fails, and drops the job it was opened on", async () => {
    viewport("phone");
    gate.hold();
    render(<Thread />);
    fireEvent.click(screen.getByRole("button", { name: "Open job" }));

    expect(screen.getByRole("status", { name: "Loading" })).toBeTruthy();
    expect(close()).toBeTruthy();

    await act(async () => gate.reject(new Error("offline")));
    expect(await screen.findByRole("button", { name: "Reload" })).toBeTruthy();
    expect(screen.getByLabelText("focus").textContent).toBe("job-1");

    fireEvent.click(close()!);
    expect(close()).toBeNull();
    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
    expect(screen.getByLabelText("focus").textContent).toBe("");
  });
});

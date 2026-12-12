import { beforeEach, describe, expect, it, vi } from "vitest";

import { chunk } from "./chunk";
import { CodeError } from "./fetchCode";
import { toast } from "./toast";
import { whenLoaded } from "./whenLoaded";

vi.mock("./toast", () => ({ toast: { info: vi.fn(), error: vi.fn(), dismiss: vi.fn() } }));

const say = { id: "find", waiting: "Finding it…", failed: "Couldn't find it" };
const said = vi.mocked(toast);

/** The button on the last failure: its name, and a press of it. */
function button() {
  const action = said.error.mock.lastCall![1]!.action as { label: string; onClick: (e: unknown) => void };
  const preventDefault = vi.fn();
  return { label: action.label, preventDefault, press: () => action.onClick({ preventDefault }) };
}

describe("whenLoaded", () => {
  beforeEach(() => vi.clearAllMocks());

  it("says nothing when the code is already in", async () => {
    const code = chunk(async () => "code");
    await code.load();
    const act = vi.fn();
    await whenLoaded(code, say, act);
    expect(act).toHaveBeenCalledWith("code");
    expect(said.info).not.toHaveBeenCalled();
  });

  it("answers at once, and clears that when the code arrives", async () => {
    let arrive!: (code: string) => void;
    const act = vi.fn();
    const done = whenLoaded(chunk(() => new Promise<string>((r) => (arrive = r))), say, act);
    expect(said.info.mock.lastCall![0]).toBe("Finding it…");
    expect(act).not.toHaveBeenCalled();
    arrive("code");
    await done;
    expect(said.dismiss).toHaveBeenCalledWith("find");
    expect(act).toHaveBeenCalledWith("code");
  });

  it("offers another try after a lost connection, which does what was asked", async () => {
    const importer = vi.fn().mockRejectedValueOnce(new CodeError("/a.js", "offline")).mockResolvedValueOnce("code");
    const act = vi.fn();
    await whenLoaded(chunk(importer), say, act);
    expect(act).not.toHaveBeenCalled();
    expect(button().label).toBe("Try again");
    const { press, preventDefault } = button();
    press();
    // Or the press would close the toast the next try is using.
    expect(preventDefault).toHaveBeenCalled();
    await vi.waitFor(() => expect(act).toHaveBeenCalledWith("code"));
  });

  it("offers a reload when the code is gone", async () => {
    await whenLoaded(chunk(() => Promise.reject(new CodeError("/a.js", "gone"))), say, vi.fn());
    expect(button().label).toBe("Reload");
  });
});

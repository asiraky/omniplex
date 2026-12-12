import { describe, expect, it, vi } from "vitest";

import { chunk } from "./chunk";
import { CodeError } from "./fetchCode";

describe("chunk", () => {
  it("imports once and keeps what arrived", async () => {
    const importer = vi.fn(async () => "code");
    const c = chunk(importer);
    expect(c.get()).toBeUndefined();
    const [a, b] = await Promise.all([c.load(), c.load()]);
    expect([a, b, c.get()]).toEqual(["code", "code", "code"]);
    await c.load();
    expect(importer).toHaveBeenCalledTimes(1);
  });

  it("forgets a failed import, so the next load tries again", async () => {
    const importer = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce("code");
    const c = chunk(importer);
    expect(await c.load()).toBeUndefined();
    expect(c.get()).toBeUndefined();
    expect(await c.load()).toBe("code");
    expect(importer).toHaveBeenCalledTimes(2);
  });

  it("tells a lost connection, worth another try, from code a reload is needed for", async () => {
    const importer = vi
      .fn()
      .mockRejectedValueOnce(new CodeError("/a.js", "offline"))
      .mockRejectedValueOnce(new CodeError("/a.js", "gone"))
      .mockRejectedValueOnce(new SyntaxError("arrived, and would not run"))
      .mockResolvedValueOnce("code");
    const c = chunk(importer);
    const failures = [];
    for (let i = 0; i < 4; i++) {
      await c.load();
      failures.push(c.failure());
    }
    expect(failures).toEqual(["offline", "gone", "gone", undefined]);
  });

  it("tells everyone waiting when it arrives, whoever fetched it, and not when it fails", async () => {
    const c = chunk(vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce("code"));
    const heard = vi.fn(() => c.get());
    const left = vi.fn();
    c.subscribe(heard);
    c.subscribe(left)();
    await c.load();
    expect(heard).not.toHaveBeenCalled();
    await c.load();
    expect(heard).toHaveReturnedWith("code");
    expect(left).not.toHaveBeenCalled();
  });
});

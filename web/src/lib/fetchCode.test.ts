// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Downloads the test answers by hand, in the order they were asked for.
let asked: { url: string; signal: AbortSignal; answer: (r: Response) => void; drop: () => void }[];
let fetchCode: typeof import("./fetchCode").fetchCode;
let STALL_MS: number;

beforeEach(async () => {
  vi.useFakeTimers();
  asked = [];
  vi.stubGlobal("fetch", (url: string, { signal }: { signal: AbortSignal }) =>
    new Promise<Response>((resolve, reject) => {
      const drop = () => reject(new TypeError("Failed to fetch"));
      signal.addEventListener("abort", drop);
      asked.push({ url, signal, answer: resolve, drop });
    }),
  );
  // Fresh: what has been downloaded is remembered for the page's life.
  vi.resetModules();
  ({ fetchCode, STALL_MS } = await import("./fetchCode"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.head.innerHTML = "";
});

const ok = () => new Response("code");
const run = vi.fn(async () => "module");
beforeEach(() => run.mockClear());

describe("fetchCode", () => {
  it("runs the import only once every file is in, and asks for each once", async () => {
    const first = fetchCode(run, ["a.js", "b.js"]);
    const second = fetchCode(run, ["b.js"]);
    expect(asked.map((a) => a.url)).toEqual(["/a.js", "/b.js"]);
    asked[0].answer(ok());
    await vi.advanceTimersByTimeAsync(0);
    expect(run).not.toHaveBeenCalled();
    asked[1].answer(ok());
    expect(await Promise.all([first, second])).toEqual(["module", "module"]);
  });

  it("leaves alone what the page was served with", async () => {
    document.head.innerHTML = `<link rel="modulepreload" href="/a.js">`;
    expect(await fetchCode(run, ["a.js"])).toBe("module");
    expect(asked).toEqual([]);
  });

  it("asks again for a file that failed, and only for that one", async () => {
    const failed = fetchCode(run, ["a.js", "b.js"]);
    asked[0].answer(ok());
    asked[1].drop();
    await expect(failed).rejects.toMatchObject({ failure: "offline" });
    expect(run).not.toHaveBeenCalled();

    const again = fetchCode(run, ["a.js", "b.js"]);
    expect(asked.map((a) => a.url)).toEqual(["/a.js", "/b.js", "/b.js"]);
    asked[2].answer(ok());
    expect(await again).toBe("module");
  });

  it.each([
    [404, "gone"],
    [502, "offline"],
  ])("takes a %i as %s", async (status, failure) => {
    const failed = fetchCode(run, ["a.js"]);
    asked[0].answer(new Response("", { status }));
    await expect(failed).rejects.toMatchObject({ failure });
  });

  it("gives up once nothing has arrived for a while, not while anything still is", async () => {
    let more!: ReadableStreamDefaultController<Uint8Array>;
    const slow = new Response(new ReadableStream<Uint8Array>({ start: (c) => void (more = c) }));
    const both = fetchCode(run, ["slow.js", "queued.js"]);
    const outcome = both.then(
      () => "in",
      (e: { failure: string }) => e.failure,
    );
    asked[0].answer(slow);
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(STALL_MS - 2000);
      more.enqueue(new Uint8Array(1));
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(asked.some((a) => a.signal.aborted)).toBe(false);
    await vi.advanceTimersByTimeAsync(STALL_MS + 2000);
    expect(await outcome).toBe("offline");
  });

  it("applies a stylesheet before the import, and takes back one that would not load", async () => {
    const sheet = () => document.querySelector<HTMLLinkElement>("link[rel=stylesheet]");
    const failed = fetchCode(run, ["a.css"]);
    asked[0].answer(ok());
    await vi.waitFor(() => expect(sheet()).toBeTruthy());
    sheet()!.dispatchEvent(new Event("error"));
    await expect(failed).rejects.toMatchObject({ failure: "offline" });
    expect(sheet()).toBeNull();

    const again = fetchCode(run, ["a.css"]);
    asked[1].answer(ok());
    await vi.waitFor(() => expect(sheet()).toBeTruthy());
    expect(run).not.toHaveBeenCalled();
    sheet()!.dispatchEvent(new Event("load"));
    expect(await again).toBe("module");
  });
});

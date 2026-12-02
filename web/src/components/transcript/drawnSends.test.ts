// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { sinceDrawn, useDrawnAge } from "./drawnSends";

let now = 0;
vi.spyOn(performance, "now").mockImplementation(() => now);
afterEach(() => {
  now += 120_000;
});

const draw = (key: string | null, drawing = true) =>
  renderHook(() => useDrawnAge(key, drawing));

describe("useDrawnAge", () => {
  it("is 0 where a send is first drawn, and its age in each view that takes it over", () => {
    draw("cmd:a").unmount();
    now += 300;
    const attaching = draw("cmd:a");
    expect(attaching.result.current).toBe(300);
    attaching.unmount();
    now += 200;
    // Measured from the first drawing, not the one before.
    expect(draw("cmd:a").result.current).toBe(500);
  });

  it("is 0 for a send no view has drawn", () => {
    draw("cmd:b");
    now += 300;
    expect(draw("cmd:c").result.current).toBe(0);
  });

  it("ends the record once the server's copy draws it", () => {
    const first = draw("cmd:d");
    now += 300;
    // The server's copy, drawn once it is in the thread's state.
    const landed = draw("cmd:d", false);
    expect(landed.result.current).toBe(300);
    landed.unmount();
    first.unmount();
    now += 100;
    expect(draw("cmd:d").result.current).toBe(0);
  });

  it("drops a send that never landed once it is older than any hand-over", () => {
    draw("cmd:e").unmount();
    now += 61_000;
    draw("cmd:f");
    expect(draw("cmd:e").result.current).toBe(0);
  });

  it("keeps nothing for a node with no send to key it by", () => {
    draw(null).unmount();
    now += 10;
    expect(draw(null).result.current).toBe(0);
  });
});

describe("sinceDrawn", () => {
  it("leaves a first drawing to its own animation", () => {
    expect(sinceDrawn(0)).toBeUndefined();
    expect(sinceDrawn(0, 800)).toBeUndefined();
  });

  it("picks an animation up where it is after the send's age", () => {
    expect(sinceDrawn(300)).toEqual({ animationDelay: "-300ms" });
    // A delayed one still waits out what is left of its delay.
    expect(sinceDrawn(300, 800)).toEqual({ animationDelay: "500ms" });
  });
});

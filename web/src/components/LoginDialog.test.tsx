// @vitest-environment jsdom
import { act, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { render, viewport } from "~/test/harness";

// The terminal's code, held back so a test can say how the fetch goes.
let settle: { resolve: (m: object) => void; reject: (e: Error) => void };

beforeEach(() => {
  vi.resetModules();
  const fetch = new Promise<object>((resolve, reject) => {
    settle = { resolve, reject };
  });
  vi.doMock("~/components/panel/TerminalSurface", () => fetch);
});

const TerminalSurface = ({ target }: { target: { login: string } }) => (
  <textarea aria-label={`terminal for ${target.login}`} />
);

async function open() {
  const { LoginDialog } = await import("./LoginDialog");
  return render(<LoginDialog instanceId="zero8" name="zero8" onEnded={() => {}} onClose={() => {}} />);
}

describe("LoginDialog", () => {
  it("is on screen before its terminal's code has arrived", async () => {
    await open();
    expect(screen.getByRole("dialog", { name: "Sign in to zero8" })).toBeTruthy();

    await act(async () => settle.resolve({ TerminalSurface }));
    // Ready to take the code, though the dialog opened with nothing to type into.
    expect(document.activeElement).toBe(await screen.findByLabelText("terminal for zero8"));
  });

  it("leaves the keyboard down on a phone, on the first sign-in and the next", async () => {
    viewport("phone");
    const first = await open();
    await act(async () => settle.resolve({ TerminalSurface }));
    const terminal = await screen.findByLabelText("terminal for zero8");
    expect(document.activeElement).not.toBe(terminal);
    first.unmount();

    await open();
    expect(document.activeElement).toBe(screen.getByRole("dialog"));
  });

  it("says so, inside the dialog, when the code cannot be fetched", async () => {
    await open();
    await act(async () => settle.reject(new Error("Importing a module script failed.")));
    expect(await screen.findByText(/Couldn't load/)).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "Sign in to zero8" })).toBeTruthy();
  });
});

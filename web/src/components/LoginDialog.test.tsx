// @vitest-environment jsdom
import { act, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { render } from "~/test/harness";

// The terminal's code, held back so a test can say how the fetch goes.
let settle: { resolve: (m: object) => void; reject: (e: Error) => void };

beforeEach(() => {
  vi.resetModules();
  const fetch = new Promise<object>((resolve, reject) => {
    settle = { resolve, reject };
  });
  vi.doMock("~/components/panel/TerminalSurface", () => fetch);
});

async function open() {
  const { LoginDialog } = await import("./LoginDialog");
  render(<LoginDialog instanceId="zero8" name="zero8" onEnded={() => {}} onClose={() => {}} />);
}

describe("LoginDialog", () => {
  it("is on screen before its terminal's code has arrived", async () => {
    await open();
    expect(screen.getByRole("dialog", { name: "Sign in to zero8" })).toBeTruthy();

    await act(async () =>
      settle.resolve({
        TerminalSurface: ({ target }: { target: { login: string } }) => <textarea aria-label={`terminal for ${target.login}`} />,
      }),
    );
    // Ready to take the code, though the dialog opened with nothing to type into.
    expect(document.activeElement).toBe(await screen.findByLabelText("terminal for zero8"));
  });

  it("says so, inside the dialog, when the code cannot be fetched", async () => {
    await open();
    await act(async () => settle.reject(new Error("Importing a module script failed.")));
    expect(await screen.findByText(/Couldn't load/)).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "Sign in to zero8" })).toBeTruthy();
  });
});

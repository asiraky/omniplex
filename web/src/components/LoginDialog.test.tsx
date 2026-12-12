// @vitest-environment jsdom
import { fireEvent, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { render, viewport } from "~/test/harness";

import { LoginDialog } from "./LoginDialog";

const endTerminal = vi.hoisted(() => vi.fn());
vi.mock("~/lib/termSocket", () => ({ endTerminal }));
vi.mock("~/components/panel/TerminalSurface", () => ({
  TerminalSurface: ({ termId, target }: { termId: string; target: { login: string } }) => (
    <textarea aria-label={`terminal for ${target.login}`} data-term={termId} />
  ),
}));
beforeEach(() => endTerminal.mockClear());

const open = (onClose = () => {}) =>
  render(<LoginDialog instanceId="zero8" name="zero8" onEnded={() => {}} onClose={onClose} />);
const terminal = () => screen.getByLabelText("terminal for zero8");

describe("LoginDialog", () => {
  it("opens ready to take the code on a desktop, and with the keyboard down on a phone", () => {
    const desktop = open();
    expect(document.activeElement).toBe(terminal());
    desktop.unmount();

    viewport("phone");
    open();
    expect(document.activeElement).toBe(screen.getByRole("dialog"));
  });

  it("ends the sign-in it started when closed", () => {
    const onClose = vi.fn();
    open(onClose);
    const { term } = terminal().dataset;
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(endTerminal.mock.calls).toEqual([[term]]);
    expect(onClose).toHaveBeenCalledOnce();
  });
});

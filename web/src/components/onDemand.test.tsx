// @vitest-environment jsdom
import { act, fireEvent, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CodeError } from "~/lib/fetchCode";
import { render, viewport } from "~/test/harness";

import { onDemand } from "./onDemand";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";

afterEach(() => vi.unstubAllGlobals());

interface Props {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onClose?: () => void;
}

const Real = ({ open = true, onOpenChange }: Props) => (
  <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent aria-describedby={undefined}>
      <DialogTitle>Real</DialogTitle>
    </DialogContent>
  </Dialog>
);

/** An import the test settles by hand, once per attempt. */
function heldImport() {
  const attempts: { resolve: (c: typeof Real) => void; reject: (e: Error) => void }[] = [];
  const importer = vi.fn(
    () => new Promise<typeof Real>((resolve, reject) => void attempts.push({ resolve, reject })),
  );
  return { importer, attempts };
}

type Placeholder = Parameters<typeof onDemand<Props>>[1];

/** A lazy dialog under a button that opens it, with something the user typed beside it. */
function setup(placeholder: Placeholder = { shape: "dialog", title: "Placeholder" }) {
  const held = heldImport();
  const Lazy = onDemand<Props>(held.importer, placeholder);
  function Host() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <textarea aria-label="draft" />
        <button type="button" onClick={() => setOpen(true)}>
          open
        </button>
        <Lazy open={open} onOpenChange={setOpen} />
      </>
    );
  }
  render(<Host />);
  return { ...held, open: () => fireEvent.click(screen.getByText("open")) };
}

const placeholder = () => screen.queryByRole("dialog", { name: "Placeholder" });
const real = () => screen.queryByRole("dialog", { name: "Real" });
const offline = new CodeError("/a.js", "offline");

describe("onDemand", () => {
  it("fetches nothing until first opened", () => {
    const { importer } = setup();
    expect(importer).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("answers the tap with a placeholder that takes focus and Escape, then gives way", async () => {
    const { open, attempts, importer } = setup();
    open();
    expect(placeholder()!.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(placeholder()).toBeNull();

    open();
    await act(async () => attempts[0].resolve(Real));
    expect(importer).toHaveBeenCalledOnce();
    expect(placeholder()).toBeNull();
    expect(real()).toBeTruthy();
  });

  it("tries again where it failed, leaving the rest of the page as it was", async () => {
    const { open, attempts } = setup();
    fireEvent.change(screen.getByLabelText("draft"), { target: { value: "half a thought" } });
    open();
    await act(async () => attempts[0].reject(offline));
    expect(placeholder()!.contains(screen.getByRole("alert"))).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(screen.queryByRole("alert")).toBeNull();
    await act(async () => attempts[1].resolve(Real));
    expect(real()).toBeTruthy();
    expect((screen.getByLabelText("draft", { exact: true }) as HTMLTextAreaElement).value).toBe("half a thought");
  });

  it("tries again by itself once the browser is back online", async () => {
    const { open, attempts } = setup();
    open();
    await act(async () => attempts[0].reject(offline));
    act(() => void window.dispatchEvent(new Event("online")));
    await act(async () => attempts[1].resolve(Real));
    expect(real()).toBeTruthy();
  });

  it("tries again on the next opening", async () => {
    const { open, attempts } = setup();
    open();
    await act(async () => attempts[0].reject(offline));
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    open();
    expect(screen.queryByRole("alert")).toBeNull();
    await act(async () => attempts[1].resolve(Real));
    expect(real()).toBeTruthy();
  });

  it("offers a reload, not another try, when the server no longer has the code", async () => {
    const { open, attempts, importer } = setup();
    const reload = vi.fn();
    open();
    await act(async () => attempts[0].reject(new CodeError("/a.js", "gone")));
    act(() => void window.dispatchEvent(new Event("online")));
    expect(importer).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    vi.stubGlobal("location", { reload });
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(reload).toHaveBeenCalledOnce();
  });

  it("brings back every copy that failed when one of them is retried", async () => {
    const { importer, attempts } = heldImport();
    const Card = onDemand<Props>(importer, ({ failed, retry }) => (
      <button type="button" onClick={retry}>
        {failed ?? "waiting"}
      </button>
    ));
    render(
      <>
        <Card />
        <Card />
      </>,
    );
    await act(async () => attempts[0].reject(offline));
    fireEvent.click(screen.getAllByText("offline")[0]);
    await act(async () => attempts[1].resolve((() => <p>here</p>) as typeof Real));
    expect(screen.getAllByText("here")).toHaveLength(2);
  });

  it("makes one entrance: the placeholder's, or its own when none was needed", async () => {
    const { open, attempts } = setup();
    const still = () => real()!.className.includes("animate-none");
    open();
    await act(async () => attempts[0].resolve(Real));
    expect(still()).toBe(true);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    open();
    expect(still()).toBe(false);
  });

  it("closes the way the surface it stands in for does", () => {
    const onClose = vi.fn();
    const onBack = vi.fn();
    const never = () => new Promise<typeof Real>(() => {});
    const Dialogish = onDemand<Props>(never, { shape: "task", title: "Dialogish" });
    const Pane = onDemand<Props & { onBack: () => void }>(never, {
      shape: "pane",
      title: "Pane",
      close: (p) => p.onBack(),
    });
    const first = render(<Dialogish onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledOnce();
    first.unmount();
    render(<Pane onBack={onBack} />);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onBack).toHaveBeenCalledOnce();
  });

  it.each(["phone", "desktop"] as const)("leaves the side panel out of sight until opened, on a %s", (kind) => {
    viewport(kind);
    const Panel = onDemand<Props>(() => new Promise(() => {}), { shape: "panel", title: "Panel" });
    const closed = render(<Panel open={false} />);
    expect(screen.queryByLabelText("Panel")).toBeNull();
    closed.unmount();
    const onClose = vi.fn();
    render(<Panel open onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledOnce();
  });
});

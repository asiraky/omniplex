// @vitest-environment jsdom
import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { render } from "~/test/harness";
import { elicitationDrafts } from "~/lib/elicitationDraft";
import type { ChildPrompt as Prompt } from "~/lib/childPrompts";
import type { PendingElicitation, PendingPermission, ThreadMeta } from "~/protocol";

import ChildPrompt from "./ChildPrompt";

const child = (over: Partial<ThreadMeta> = {}) =>
  ({ id: "child-1", title: "Fix the flaky test", createdAt: 0, headSeq: 3, ...over }) as ThreadMeta;

const permission: PendingPermission = {
  requestId: "perm-1",
  toolCallId: "t1",
  toolName: "Bash",
  title: "Run `ls`",
  options: [
    { optionId: "yes", name: "Allow", kind: "allow_once" },
    { optionId: "no", name: "Deny", kind: "reject_once" },
  ] as PendingPermission["options"],
};

// Drafts are module-level and keyed by request, so every test gets its own id.
let seq = 0;
const question = (): PendingElicitation => ({
  requestId: `q-${++seq}`,
  prompt: "Which token?",
  schema: { type: "object", properties: { token: { type: "string" } } },
});

function mount(prompt: Prompt, position?: string) {
  const handlers = { onOpen: vi.fn(), onResolvePermission: vi.fn(), onResolveElicitation: vi.fn() };
  render(<ChildPrompt prompt={prompt} position={position} {...handlers} />);
  return handlers;
}

describe("ChildPrompt", () => {
  it("names the child asking, and opens that child from its header", () => {
    const h = mount({ child: child(), kind: "permission", request: permission });
    fireEvent.click(screen.getByRole("button", { name: "Open thread Fix the flaky test" }));
    expect(h.onOpen).toHaveBeenCalledWith("child-1");
    expect(h.onResolvePermission).not.toHaveBeenCalled();
  });

  it("names an untitled child all the same", () => {
    const h = mount({ child: child({ title: "" }), kind: "permission", request: permission });
    fireEvent.click(screen.getByRole("button", { name: "Open thread Untitled" }));
    expect(h.onOpen).toHaveBeenCalledWith("child-1");
  });

  it("answers an approval with the child's prompt and the option picked", () => {
    const prompt: Prompt = { child: child(), kind: "permission", request: permission };
    const h = mount(prompt);
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(h.onResolvePermission).toHaveBeenCalledWith(prompt, "reject_once", "no");
    expect(h.onResolveElicitation).not.toHaveBeenCalled();
  });

  it("answers a question with the child's prompt and the value given", () => {
    const prompt: Prompt = { child: child(), kind: "question", request: question() };
    const h = mount(prompt);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "abc" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(h.onResolveElicitation).toHaveBeenCalledWith(prompt, "accept", { token: "abc" });
    expect(h.onResolvePermission).not.toHaveBeenCalled();
  });

  it("declines a question with the child's prompt", () => {
    const prompt: Prompt = { child: child(), kind: "question", request: question() };
    const h = mount(prompt);
    fireEvent.click(screen.getByRole("button", { name: "Decline" }));
    expect(h.onResolveElicitation).toHaveBeenCalledWith(prompt, "decline", undefined);
  });

  it("opens the child from a question's header too", () => {
    const h = mount({ child: child({ id: "child-2", title: "Other" }), kind: "question", request: question() });
    fireEvent.click(screen.getByRole("button", { name: "Open thread Other" }));
    expect(h.onOpen).toHaveBeenCalledWith("child-2");
  });

  // The child's reads prune drafts by its own id, so a half-typed answer has
  // to be filed under the child, not the parent showing it.
  it("keeps a half-typed answer under the child's thread", () => {
    const request = question();
    mount({ child: child({ id: "child-3" }), kind: "question", request });
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "half" } });
    expect(elicitationDrafts.get(request.requestId)).toBeDefined();
    elicitationDrafts.keepOnly("parent", []);
    expect(elicitationDrafts.get(request.requestId)).toBeDefined();
    elicitationDrafts.keepOnly("child-3", []);
    expect(elicitationDrafts.get(request.requestId)).toBeUndefined();
  });
});

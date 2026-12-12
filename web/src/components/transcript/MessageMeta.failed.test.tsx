// @vitest-environment jsdom
import { act, fireEvent, screen } from "@testing-library/react";
import { createRef } from "react";
import { expect, it, vi } from "vitest";

import { ReadAloudContext } from "~/lib/readAloud";
import { render } from "~/test/harness";

import { MessageMeta } from "./MessageMeta";

const link = vi.hoisted(() => ({ failure: "offline" as "offline" | undefined }));
vi.mock("./PlayButton", async () => {
  const { CodeError } = await import("~/lib/fetchCode");
  return {
    get default() {
      if (link.failure) throw new CodeError("PlayButton", link.failure);
      return () => <p>the real one</p>;
    },
  };
});

it("says on the button that read aloud did not load, and tries again when pressed", async () => {
  render(
    <ReadAloudContext.Provider value={{ threadId: "t1", title: "A thread" }}>
      <MessageMeta
        item={{ id: "m1", kind: "message", role: "agent", text: "An answer." }}
        speakRef={createRef()}
      />
    </ReadAloudContext.Provider>,
  );
  const failed = await screen.findByRole("button", { name: /failed.*Try again/ });
  link.failure = undefined;
  fireEvent.click(failed);
  await act(() => vi.dynamicImportSettled());
  expect(await screen.findByText("the real one")).toBeTruthy();
});

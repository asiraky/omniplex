// @vitest-environment jsdom
import { screen } from "@testing-library/react";
import { expect, it } from "vitest";

import { render } from "~/test/harness";

import { loadQueuedCard } from "./loadQueuedCard";
import { QueuedPrompts } from "./QueuedPrompts";

// Its own file: the lazy card settles once per module, and this is about the
// first card ever drawn.
it("draws the first card in the render that sends it once the card is fetched", async () => {
  await loadQueuedCard();
  render(
    <QueuedPrompts
      queued={[]}
      sending={[{ commandId: "c1", text: "then this", attachments: [], status: "pending" }]}
      threadId="t"
      artefacts={[]}
      busy
      steers
    />,
  );
  expect(screen.getByText("then this")).toBeTruthy();
});

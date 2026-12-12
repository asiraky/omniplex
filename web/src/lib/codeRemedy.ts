import { reload } from "~/app/draftFiles";

import type { CodeFailure } from "./fetchCode";

/**
 * What to tell the user about code that did not load, and what its button
 * says. What is typed is kept on the device, and reload() waits for a new
 * thread's files to be.
 */
export const remedy: Record<CodeFailure, { hint: string; action: string }> = {
  offline: { hint: "Check your connection.", action: "Try again" },
  gone: { hint: "Omniplex may have been updated. Unsent text is kept.", action: "Reload" },
};

/** What that button does. */
export function recover(failure: CodeFailure | undefined, tryAgain: () => void) {
  if (failure === "gone") reload();
  else tryAgain();
}

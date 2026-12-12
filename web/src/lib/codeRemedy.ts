import type { CodeFailure } from "./fetchCode";

/**
 * What to tell the user about code that did not load, and what its button
 * says. Only what is in the composer is kept on the device, so a reload is
 * only promised to keep that.
 */
export const remedy: Record<CodeFailure, { hint: string; action: string }> = {
  offline: { hint: "Check your connection.", action: "Try again" },
  gone: { hint: "Omniplex may have been updated. Unsent messages are kept.", action: "Reload" },
};

/** What that button does. */
export function recover(failure: CodeFailure | undefined, tryAgain: () => void) {
  if (failure === "gone") location.reload();
  else tryAgain();
}

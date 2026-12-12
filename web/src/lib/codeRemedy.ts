import type { CodeFailure } from "./fetchCode";

/**
 * What to tell the user about code that did not load, and what its button
 * says. Only the composer's text is sure to be kept on the device (a new
 * thread's files are not), so that is all a reload is promised to keep.
 */
export const remedy: Record<CodeFailure, { hint: string; action: string }> = {
  offline: { hint: "Check your connection.", action: "Try again" },
  gone: { hint: "Omniplex may have been updated. Unsent text is kept.", action: "Reload" },
};

/** What that button does. */
export function recover(failure: CodeFailure | undefined, tryAgain: () => void) {
  if (failure === "gone") location.reload();
  else tryAgain();
}

import type { CodeFailure } from "./fetchCode";

/**
 * What to tell the user about code that did not load, and what its button
 * says. Text in the composer is kept on the device. Files attached to a new
 * thread are not, so a reload says it may lose them.
 */
export const remedy: Record<CodeFailure, { hint: string; action: string }> = {
  offline: { hint: "Check your connection.", action: "Try again" },
  gone: { hint: "Omniplex may have been updated. Unsent text is kept, but attached files may not be.", action: "Reload" },
};

/** What that button does. */
export function recover(failure: CodeFailure | undefined, tryAgain: () => void) {
  if (failure === "gone") location.reload();
  else tryAgain();
}

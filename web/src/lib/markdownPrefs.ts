import { pref, useBoolPref } from "./devicePref";

// On by default, phone and desktop alike: Markdown is read in a column (the
// transcript, the side panel) that a long command or diagram overruns at any
// width, and sideways scrolling inside it is the worse failure.
const CODE_WRAP = pref("omniplex.markdownCodeWrap", true);

/** Whether long lines in Markdown code blocks wrap, and a setter that persists it. */
export function useCodeWrap(): [boolean, (wrap: boolean) => void] {
  return useBoolPref(CODE_WRAP);
}

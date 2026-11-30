import { pref, useBoolPref } from "./devicePref";

// On by default, phone and desktop alike: Markdown is read in a column (the
// transcript, the side panel) that a long command or diagram overruns at any
// width, and sideways scrolling inside it is the worse failure.
const CODE_WRAP = pref("omniplex.markdownCodeWrap", true);

/** Whether long lines in Markdown code blocks wrap, and a setter that persists it. */
export function useCodeWrap(): [boolean, (wrap: boolean) => void] {
  return useBoolPref(CODE_WRAP);
}

/**
 * A code block's `pre`, wrapped or scrolling sideways. Wrapped, a token longer
 * than the line (a URL, a hash) breaks anywhere rather than pushing the block
 * wider than its column.
 */
export function codePreClass(wrap: boolean): string {
  return wrap
    ? "p-2.5 font-mono text-[12px] leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]"
    : "scroll-thin overflow-x-auto overscroll-x-contain p-2.5 font-mono text-[12px] leading-relaxed";
}

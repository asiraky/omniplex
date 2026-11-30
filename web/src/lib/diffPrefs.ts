import { pref, useBoolPref } from "./devicePref";

// How the diff viewer reads. Global, per device: see `./devicePref`.

// All off by default. A unified diff you can scan by column, with nothing
// hidden, is the normal way to read one; each of these is an escape hatch.
const WRAP = pref("omniplex.diffWrap", false);
const SPLIT = pref("omniplex.diffSplit", false);
const IGNORE_WHITESPACE = pref("omniplex.diffIgnoreWhitespace", false);
const HIDE_TESTS = pref("omniplex.diffHideTests", false);
const FULL_CONTEXT = pref("omniplex.diffFullContext", false);

/** Whether long lines soft-wrap, and a setter that persists it. */
export function useDiffWrap(): [boolean, (wrap: boolean) => void] {
  return useBoolPref(WRAP);
}

/** Whether diffs show old and new side by side rather than unified. */
export function useDiffSplit(): [boolean, (split: boolean) => void] {
  return useBoolPref(SPLIT);
}

/** Whether diffs are asked for with whitespace-only changes left out. */
export function useDiffIgnoreWhitespace(): [boolean, (ignore: boolean) => void] {
  return useBoolPref(IGNORE_WHITESPACE);
}

/** Whether test files are left out of the changed-file list. */
export function useDiffHideTests(): [boolean, (hide: boolean) => void] {
  return useBoolPref(HIDE_TESTS);
}

/** Whether diffs show whole files rather than hunks with a few lines around them. */
export function useDiffFullContext(): [boolean, (full: boolean) => void] {
  return useBoolPref(FULL_CONTEXT);
}

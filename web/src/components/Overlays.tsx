import { useIdlePrefetch } from "~/useChunk";

import { onDemand } from "./onDemand";

// The palette and the shortcuts list stay out of the first load. Both are
// fetched once the page is idle, so the first ⌘K rarely waits; when it does,
// a placeholder holds the keys until the real one arrives.
export const LazyCommandPalette = onDemand(() => import("./CommandPalette").then((m) => m.CommandPalette), {
  shape: "sheet",
  title: "Command palette",
  bare: true,
  className:
    "max-md:h-[100dvh] max-md:pt-[env(safe-area-inset-top)] md:top-[15%] md:max-w-xl md:translate-y-0",
});
export const LazyShortcutsHelp = onDemand(() => import("./ShortcutsHelp").then((m) => m.ShortcutsHelp), {
  shape: "task",
  title: "Keyboard shortcuts",
  className: "md:max-w-lg",
});

/** Fetches the palette and the shortcuts list once the page has settled. */
export function usePrefetchOverlays() {
  useIdlePrefetch(LazyCommandPalette.code, LazyShortcutsHelp.code);
}

import { chunk } from "~/lib/chunk";

// What the composer's pickers and popovers show once opened stays out of the
// first load. Each prefetches its own once the page is idle, so a first open
// rarely waits. Kept apart from the components so a test can load them up front.

/** The model picker's search, account rail and model list. */
export const modelList = chunk(() => import("./ModelList").then((m) => m.ModelList));

/** The rows of the composer's slash menu. */
export const commandMenuList = chunk(() =>
  import("./composer/CommandMenuList").then((m) => m.CommandMenuList),
);

/** The stash and recent-prompts menu's rows. */
export const historyMenuContent = chunk(() =>
  import("./composer/ComposerHistoryMenuContent").then((m) => m.ComposerHistoryMenuContent),
);

/** The context meter's popover: the bar, its categories and what compacts when. */
export const contextMeterDetail = chunk(() =>
  import("./ContextMeterDetail").then((m) => m.ContextMeterDetail),
);

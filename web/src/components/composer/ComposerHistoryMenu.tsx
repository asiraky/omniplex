import { HistoryIcon } from "lucide-react";
import { lazy, Suspense } from "react";

import type { StashEntry } from "~/app/stashStore";
import { Button } from "~/components/ui/button";
import { DropdownMenu, DropdownMenuTrigger } from "~/components/ui/dropdown-menu";

/** How many sent prompts the menu offers; ArrowUp walks back through all those loaded. */
export const MENU_RECENT = 8;

export type HistoryMenuProps = {
  disabled: boolean;
  /** There is text or a ready attachment to park. */
  canStash: boolean;
  /** Newest first. */
  stashed: readonly StashEntry[];
  /** Newest first. */
  recent: readonly string[];
  onStash: () => void;
  onTake: (id: string) => void;
  onDrop: (id: string) => void;
  onRecall: (text: string) => void;
  /** The menu has gone after a pick, so focus can go where the pick wants it. */
  onPicked: () => void;
};

// Only the button is on the first paint: what the menu lists is fetched when a
// pointer or focus reaches it, and opens a moment later on the first use if not.
const loadContent = () => import("./ComposerHistoryMenuContent");
const Content = lazy(loadContent);
const preload = () => void loadContent();

/**
 * The composer's one menu for words that are not in it right now: parking the
 * draft, the drafts parked so far, and the prompts already sent in this
 * thread. A phone has no ArrowUp, so this is its way back to an earlier prompt.
 */
export function ComposerHistoryMenu({ disabled, ...content }: HistoryMenuProps) {
  return (
    // Not modal: a modal menu holds focus inside itself until it is gone, and
    // a pick has to type into the textarea while it is still closing.
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          disabled={disabled}
          aria-label="Stash and recent prompts"
          title="Stash and recent prompts"
          className="text-muted-foreground hover:text-foreground size-11 shrink-0 rounded-full md:size-8"
          onPointerEnter={preload}
          onFocus={preload}
        >
          <HistoryIcon />
        </Button>
      </DropdownMenuTrigger>
      <Suspense fallback={null}>
        <Content {...content} />
      </Suspense>
    </DropdownMenu>
  );
}

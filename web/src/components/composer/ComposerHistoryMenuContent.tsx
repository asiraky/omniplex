import { PaperclipIcon, XIcon, BookmarkPlusIcon } from "lucide-react";
import { useRef, type SyntheticEvent } from "react";

import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "~/components/ui/dropdown-menu";

import type { HistoryMenuProps } from "./ComposerHistoryMenu";

/** The menu's contents, fetched the first time it is opened (see ComposerHistoryMenu). */
export default function ComposerHistoryMenuContent({
  canStash,
  stashed,
  recent,
  onStash,
  onTake,
  onDrop,
  onRecall,
  onPicked,
}: Omit<HistoryMenuProps, "disabled">) {
  // Whether the menu closed on a pick. Focus is the pick's to place, not the
  // trigger's, and only once the menu is gone: until then the item under the
  // pointer can take focus back, and leaves it on the page as it unmounts.
  const picked = useRef(false);
  const pick = (run: () => void) => () => {
    picked.current = true;
    run();
  };
  return (
    <DropdownMenuContent
      side="top"
      align="start"
      // Off the screen's edges on a phone, where the menu is near its width.
      collisionPadding={12}
      className="w-80 max-w-[calc(100vw-1.5rem)]"
      onCloseAutoFocus={(e) => {
        if (!picked.current) return;
        picked.current = false;
        e.preventDefault();
        onPicked();
      }}
    >
      <DropdownMenuItem disabled={!canStash} onSelect={pick(onStash)} className={ROW}>
        <BookmarkPlusIcon />
        Stash draft
      </DropdownMenuItem>

      {stashed.length > 0 && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuLabel className={LABEL}>Stashed</DropdownMenuLabel>
          {stashed.map((entry) => (
            <DropdownMenuItem
              key={entry.id}
              onSelect={pick(() => onTake(entry.id))}
              // The keyboard's way to the remove button, which arrow keys skip.
              onKeyDown={(e) => {
                if (e.key !== "Delete" && e.key !== "Backspace") return;
                e.preventDefault();
                onDrop(entry.id);
              }}
              className={ROW}
            >
              <span className="min-w-0 flex-1">
                <Snippet text={entry.text} />
                {entry.attachments.length > 0 && (
                  <span className="text-muted-foreground mt-0.5 flex items-center gap-1 text-xs">
                    <PaperclipIcon className="size-3" />
                    {entry.attachments.length === 1
                      ? "1 attachment"
                      : `${entry.attachments.length} attachments`}
                  </span>
                )}
              </span>
              <button
                type="button"
                aria-label="Remove stashed draft"
                title="Remove"
                // The row picks on pointer up and on click; this button's
                // press must reach neither.
                onPointerDown={stop}
                onPointerUp={stop}
                onClick={(e) => {
                  stop(e);
                  onDrop(entry.id);
                }}
                className="text-muted-foreground hover:text-foreground hover:bg-muted -my-1 -mr-1 flex size-7 shrink-0 items-center justify-center rounded-sm pointer-coarse:size-10"
              >
                <XIcon className="size-3.5" />
              </button>
            </DropdownMenuItem>
          ))}
        </>
      )}

      <DropdownMenuSeparator />
      <DropdownMenuLabel className={LABEL}>Recent prompts</DropdownMenuLabel>
      {recent.length === 0 ? (
        <p className="text-muted-foreground px-2 py-1.5 text-sm">No recent prompts</p>
      ) : (
        recent.map((text) => (
          // Each prompt is listed once, so its text is its key.
          <DropdownMenuItem key={text} onSelect={pick(() => onRecall(text))} className={ROW}>
            <Snippet text={text} />
          </DropdownMenuItem>
        ))
      )}
    </DropdownMenuContent>
  );
}

// A fingertip's height on a touch screen.
const ROW = "items-start pointer-coarse:min-h-11 pointer-coarse:py-2.5";
const LABEL = "text-muted-foreground text-xs font-normal";

function stop(e: SyntheticEvent) {
  e.preventDefault();
  e.stopPropagation();
}

/** A prompt's first two lines, its breaks folded to spaces. */
function Snippet({ text }: { text: string }) {
  const flat = text.trim().replace(/\s+/g, " ");
  return (
    <span className={flat ? "line-clamp-2 break-words" : "text-muted-foreground italic"}>
      {flat || "No text"}
    </span>
  );
}

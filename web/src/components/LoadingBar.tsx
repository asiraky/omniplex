import { XIcon } from "lucide-react";

import type { LoadState } from "~/useChunk";

import { ChunkFallback } from "./ChunkFallback";
import { IconButton } from "./IconButton";

// The z-index lifts it over the fade at the top of the chat, which would wash out its words.
/** A bar across the top of the chat for something asked of it whose code has not arrived. */
export function LoadingBar({ what, onClose, ...load }: LoadState & { what: string; onClose: () => void }) {
  return (
    <div className="bg-background relative z-10 flex shrink-0 items-center gap-1 border-b px-2 py-1 md:px-3">
      <ChunkFallback {...load} what={what} className="min-h-0 flex-1 flex-row text-left text-[13px]" />
      <IconButton label="Close" onClick={onClose}>
        <XIcon />
      </IconButton>
    </div>
  );
}

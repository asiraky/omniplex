import { XIcon } from "lucide-react";
import type { ReactNode } from "react";

/** A phone sheet's head: a grab handle, "Work", and its X. */
export function SheetHead({ onClose, children }: { onClose: () => void; children?: ReactNode }) {
  return (
    <div className="shrink-0">
      <div aria-hidden className="bg-muted-foreground/50 mx-auto mt-2 mb-0.5 h-1 w-[38px] rounded-full" />
      <div className="flex items-center gap-2 py-1 pr-2 pl-3.5">
        <div className="min-w-0 flex-1 truncate text-[15px] font-[650]">{children ?? "Work"}</div>
        <button
          type="button"
          aria-label="Close work"
          onClick={onClose}
          className="text-muted-foreground hover:bg-accent flex size-10 shrink-0 items-center justify-center rounded-[10px] outline-none"
        >
          <XIcon className="size-4" />
        </button>
      </div>
    </div>
  );
}

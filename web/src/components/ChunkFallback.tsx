import type { ReactNode } from "react";

import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { remedy } from "~/lib/codeRemedy";
import { cn } from "~/lib/utils";
import type { LoadState } from "~/useChunk";

/**
 * What stands in for code that has not arrived: a spinner, or once the fetch
 * has failed, what went wrong and a way out. A dropped connection is worth
 * another try. Anything else is most likely a page older than the server, and
 * takes a reload.
 */
export function ChunkFallback({
  failed,
  retry,
  what = "this",
  className,
}: LoadState & {
  /** What did not load, as it reads after "Couldn't load". */
  what?: string;
  className?: string;
}) {
  return (
    <div
      role={failed && "alert"}
      className={cn(
        "text-muted-foreground flex min-h-24 flex-col items-center justify-center gap-3 text-center",
        className,
      )}
    >
      {failed ? (
        <>
          <p>
            Couldn't load {what}. {remedy[failed].hint}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="pointer-coarse:min-h-11"
            onClick={retry}
          >
            {remedy[failed].action}
          </Button>
        </>
      ) : (
        <Spinner />
      )}
    </div>
  );
}

/**
 * The same for a control that comes with the screen and has no room for a
 * sentence: its face, dimmed, until the code is in. A failure is spelled out on
 * the button, since a phone shows no tooltip and the press may reload the page.
 */
export function ControlFallback({
  failed,
  retry,
  what,
  className,
  children,
}: LoadState & { what: string; className: string; children: ReactNode }) {
  return (
    <button
      type="button"
      disabled={!failed}
      onClick={retry}
      aria-label={failed ? undefined : `Loading ${what}`}
      className={cn(className, "disabled:animate-pulse", failed && "text-destructive hover:text-destructive")}
    >
      {failed ? (
        <>
          <span>{what} failed</span> <span className="underline">{remedy[failed].action}</span>
        </>
      ) : (
        children
      )}
    </button>
  );
}

import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { cn } from "~/lib/utils";
import type { LoadState } from "~/useChunk";

/**
 * What stands in for code that has not arrived: a spinner, or once the fetch
 * has failed, what went wrong and a way out. A dropped connection is worth
 * another try. Anything else is most likely a page older than the server, and
 * takes a reload; the composer's drafts are kept on the device, so they come
 * through it.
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
            Couldn't load {what}.{" "}
            {failed === "offline"
              ? "Check your connection."
              : "Omniplex may have been updated. Your drafts are kept."}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="pointer-coarse:min-h-11"
            onClick={retry}
          >
            {failed === "offline" ? "Try again" : "Reload"}
          </Button>
        </>
      ) : (
        <Spinner />
      )}
    </div>
  );
}

import { RefreshCwIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { useAccountActions } from "~/lib/accountActions";
import { isSignedOut, type PickerInstance } from "~/lib/models";
import { toast } from "~/lib/toast";
import { cn, errorText } from "~/lib/utils";

/**
 * One line saying why an account cannot run, and the way to fix it. It shares
 * the status bar's shape, which is what sits in this place over a thread.
 */
export function AccountNotice({
  instance,
  onLeave,
}: {
  instance: PickerInstance;
  /** An action is about to open something else: a menu showing this closes. */
  onLeave?: () => void;
}) {
  const actions = useAccountActions();
  const [checking, setChecking] = useState(false);
  if (instance.availability.state === "ready") return null;

  const signedOut = isSignedOut(instance);
  const reason = instance.availability.reason || "Unavailable.";
  const recheck = async () => {
    setChecking(true);
    try {
      await actions?.recheck();
    } catch (e) {
      toast.error("Could not check again", { description: errorText(e) });
    } finally {
      setChecking(false);
    }
  };

  return (
    <div
      role="status"
      className="bg-card border-attention/60 flex min-h-9 items-center gap-2 rounded-[18px] border py-0.5 pr-1 pl-3 text-[12px]"
    >
      <span aria-hidden className="bg-attention size-2 shrink-0 rounded-full" />
      <span className="min-w-0 flex-1 py-1 break-words">
        {signedOut
          ? `${instance.name} is signed out`
          : // The server's own reason often names the account already.
            reason.startsWith(instance.name)
            ? reason
            : `${instance.name}: ${reason}`}
      </span>
      {actions && (
        <>
          <Button
            // This also sits inside forms, which neither button submits.
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Check again"
            title="Check again"
            disabled={checking}
            onClick={() => void recheck()}
            className="hit-44 text-muted-foreground relative size-7 shrink-0 rounded-full"
          >
            <RefreshCwIcon className={cn("size-3.5", checking && "animate-spin")} />
          </Button>
          <Button
            type="button"
            size="sm"
            variant={signedOut ? "default" : "outline"}
            onClick={() => {
              onLeave?.();
              if (signedOut) actions.signIn(instance.id);
              else actions.manage();
            }}
            className="hit-44 relative h-7 shrink-0 rounded-full px-3 text-[12px]"
          >
            {signedOut ? "Sign in" : "Providers…"}
          </Button>
        </>
      )}
    </div>
  );
}

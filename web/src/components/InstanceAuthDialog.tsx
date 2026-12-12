import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { chunk } from "~/lib/chunk";
import { useChunk } from "~/useChunk";

import type { AuthWires } from "./AuthFlowDialog";
import { ChunkFallback } from "./ChunkFallback";

// Only the body is split out: the dialog has to open on the tap, however long
// the rest takes to come down.
const methods = chunk(() => import("./AuthFlowDialog").then((m) => m.AuthMethods));

/**
 * The standalone sign-in dialog, for a provider account whose sign-in is a
 * structured flow, so signing back in does not mean finding the account in
 * Providers settings first.
 */
export function InstanceAuthDialog({
  wires,
  instanceId,
  instanceName,
  onOpenTerminal,
  onChanged,
  onClose,
}: {
  wires: AuthWires;
  instanceId: string;
  instanceName: string;
  onOpenTerminal: () => void;
  /** A credential was added or removed, so the account's state may have changed. */
  onChanged: () => void;
  onClose: () => void;
}) {
  const { loaded: AuthMethods, failed } = useChunk(methods);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent fullscreenOnMobile className="flex max-h-[min(90dvh,40rem)] flex-col gap-0 p-0 md:max-w-md">
        <DialogHeader className="border-b px-6 py-4 pt-[calc(1rem+env(safe-area-inset-top))] pr-16 text-left md:pt-4 md:pr-6">
          <DialogTitle>Sign in — {instanceName}</DialogTitle>
          <DialogDescription>
            Connect a credential for this account. Threads pick the change up as soon as it lands.
          </DialogDescription>
        </DialogHeader>
        <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-6 py-5">
          {AuthMethods ? (
            <AuthMethods
              wires={wires}
              instanceId={instanceId}
              onOpenTerminal={onOpenTerminal}
              onChanged={onChanged}
            />
          ) : (
            <ChunkFallback failed={failed} className="text-sm" />
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

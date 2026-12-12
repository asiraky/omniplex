import { PlusIcon } from "lucide-react";

import { AccountNotice } from "~/components/AccountNotice";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { useAccountActions } from "~/lib/accountActions";
import { pickerInstances, type PickerInstance } from "~/lib/models";
import type { HarnessMeta } from "~/protocol";

/**
 * Why a chosen account cannot start. Only the chosen: the model picker marks
 * the others, so a signed-out account nobody picked says nothing here.
 */
export function InstanceAlerts({
  harnesses,
  instances,
}: {
  harnesses: HarnessMeta[];
  /** The accounts the draft would run under: one, or more when comparing. */
  instances: (PickerInstance | undefined)[];
}) {
  const actions = useAccountActions();
  // No account anywhere: there is nothing to pick and nothing to sign in to,
  // so the one way forward is adding one. With a single agent on offer that
  // agent is preselected.
  if (harnesses.length > 0 && pickerInstances(harnesses).length === 0) {
    const only = harnesses.length === 1 ? harnesses[0] : undefined;
    return (
      <Alert>
        <AlertDescription>
          <span>{only?.availability.reason || "No accounts yet. Add one to start a thread."}</span>
          {actions && (
            <div className="mt-2 flex flex-wrap gap-2">
              <Button size="sm" onClick={() => actions.addAccount(only?.id ?? null)}>
                <PlusIcon />
                Add account
              </Button>
            </div>
          )}
        </AlertDescription>
      </Alert>
    );
  }
  // Two models on one account are one thing to fix.
  return [...new Map(instances.map((i) => [i?.id, i])).values()].map(
    (i) => i && <AccountNotice key={i.id} instance={i} />,
  );
}
